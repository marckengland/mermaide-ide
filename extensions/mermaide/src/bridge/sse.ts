import { EventEnvelope } from "@mermaide/protocol";

export interface SseFrame {
  readonly id: string | undefined;
  readonly event: string;
  readonly data: string;
}

/**
 * Incremental parser for `text/event-stream` (the subset the Core sends: `id`, `event`,
 * `data`, and `:` comments). Feed it chunks; it returns the frames each chunk completes.
 */
export class SseParser {
  #buffer = "";

  push(chunk: string): SseFrame[] {
    this.#buffer += chunk.replace(/\r\n?/g, "\n");
    const frames: SseFrame[] = [];
    for (let end = this.#buffer.indexOf("\n\n"); end >= 0; end = this.#buffer.indexOf("\n\n")) {
      const block = this.#buffer.slice(0, end);
      this.#buffer = this.#buffer.slice(end + 2);
      let id: string | undefined;
      let event = "message";
      const data: string[] = [];
      for (const line of block.split("\n")) {
        if (line === "" || line.startsWith(":")) continue;
        const colon = line.indexOf(":");
        const field = colon < 0 ? line : line.slice(0, colon);
        const value = colon < 0 ? "" : line.slice(colon + 1).replace(/^ /, "");
        if (field === "id") id = value;
        else if (field === "event") event = value;
        else if (field === "data") data.push(value);
      }
      if (data.length > 0 || id !== undefined) frames.push({ id, event, data: data.join("\n") });
    }
    return frames;
  }
}

export type StreamItem =
  | { readonly kind: "event"; readonly event: EventEnvelope }
  | { readonly kind: "reset" }
  | { readonly kind: "connected" };

/**
 * A reconnecting subscription to the Core's `/v1/event` stream. It resumes with
 * `Last-Event-ID` after a drop, and reports a reset when the Core says events were missed.
 */
export class CoreEventStream {
  readonly #url: string;
  readonly #token: string;
  readonly #onItem: (item: StreamItem) => void;
  readonly #onMalformed: (detail: string) => void;
  #lastEventId: string | undefined;
  #controller: AbortController | undefined;
  #closed = false;

  constructor(options: { readonly baseUrl: string; readonly token: string; readonly onItem: (item: StreamItem) => void; readonly onMalformed?: (detail: string) => void }) {
    this.#url = `${options.baseUrl.replace(/\/$/, "")}/v1/event`;
    this.#token = options.token;
    this.#onItem = options.onItem;
    this.#onMalformed = options.onMalformed ?? (() => undefined);
  }

  get lastEventId(): string | undefined {
    return this.#lastEventId;
  }

  /** Resume after this id on the next connection (the Core replays or sends a reset). */
  resumeFrom(id: string): void {
    this.#lastEventId = id;
  }

  /** Connect and read until the stream ends or `close()` is called. Resolves when the connection ends. */
  async runOnce(): Promise<void> {
    if (this.#closed) return;
    const controller = new AbortController();
    this.#controller = controller;
    const headers: Record<string, string> = { authorization: `Bearer ${this.#token}`, accept: "text/event-stream" };
    if (this.#lastEventId) headers["last-event-id"] = this.#lastEventId;
    try {
      const response = await fetch(this.#url, { headers, signal: controller.signal });
      if (!response.ok || !response.body) throw new Error(`event stream HTTP ${response.status}`);
      const parser = new SseParser();
      const decoder = new TextDecoder();
      for await (const chunk of response.body) {
        for (const frame of parser.push(decoder.decode(chunk, { stream: true }))) this.#handle(frame);
      }
    } catch (error) {
      if (!controller.signal.aborted) throw error;
    } finally {
      this.#controller = undefined;
    }
  }

  close(): void {
    this.#closed = true;
    this.#controller?.abort();
  }

  #handle(frame: SseFrame): void {
    if (frame.id) this.#lastEventId = frame.id;
    if (frame.event === "server.connected") return this.#onItem({ kind: "connected" });
    if (frame.event === "server.reset") return this.#onItem({ kind: "reset" });
    let json: unknown;
    try {
      json = JSON.parse(frame.data);
    } catch {
      return this.#onMalformed(`not JSON: ${frame.data.slice(0, 200)}`);
    }
    const parsed = EventEnvelope.safeParse(json);
    if (!parsed.success) return this.#onMalformed(parsed.error.message);
    this.#onItem({ kind: "event", event: parsed.data });
  }
}
