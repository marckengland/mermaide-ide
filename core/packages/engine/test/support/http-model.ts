// Test support: a minimal model client over real HTTP + SSE, so provider faults (5xx, a
// dropped socket, a silent server) go through Node's real network stack. The production
// provider adapters arrive in task 2.x; this only speaks a tiny test protocol:
//   data: {"type":"text-delta","text":"…"}   (any ModelEvent as JSON, one per SSE event)
import { ProviderFailure, type ModelClient, type ModelEvent, type ModelRequest } from "../../src/index.ts";

const classify = (status: number): ProviderFailure =>
  new ProviderFailure(
    status === 401 || status === 403
      ? { class: "auth", retryable: false, message: `HTTP ${status}`, status }
      : status === 429
        ? { class: "rate_limit", retryable: true, message: `HTTP ${status}`, status }
        : status >= 500
          ? { class: "server", retryable: true, message: `HTTP ${status}`, status }
          : { class: "invalid_request", retryable: false, message: `HTTP ${status}`, status },
  );

function isModelEvent(value: unknown): value is ModelEvent {
  if (typeof value !== "object" || value === null || !("type" in value)) return false;
  switch (value.type) {
    case "text-delta":
      return "text" in value && typeof value.text === "string";
    case "tool-call":
      return "callId" in value && typeof value.callId === "string" && "name" in value && typeof value.name === "string" && "args" in value;
    case "keepalive":
      return true;
    case "finish":
      return "reason" in value && (value.reason === "stop" || value.reason === "tool-calls" || value.reason === "max-tokens");
    default:
      return false;
  }
}

export class HttpSseModel implements ModelClient {
  readonly #url: string;
  constructor(url: string) {
    this.#url = url;
  }

  async *stream(request: ModelRequest, signal: AbortSignal): AsyncGenerator<ModelEvent> {
    const response = await fetch(this.#url, { method: "POST", body: JSON.stringify({ step: request.step }), signal, headers: { "content-type": "application/json" } });
    if (!response.ok || !response.body) throw classify(response.status);
    let buffer = "";
    for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
      buffer += chunk;
      for (let end = buffer.indexOf("\n\n"); end >= 0; end = buffer.indexOf("\n\n")) {
        const frame = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        const data = frame
          .split("\n")
          .filter((line) => line.startsWith("data: "))
          .map((line) => line.slice(6))
          .join("\n");
        if (!data) continue;
        const event: unknown = JSON.parse(data);
        if (typeof event === "object" && event !== null && "type" in event && event.type === "error" && "status" in event && typeof event.status === "number") {
          throw classify(event.status);
        }
        if (!isModelEvent(event)) throw new Error(`Unexpected event from the test server: ${data}`);
        yield event;
      }
    }
  }
}
