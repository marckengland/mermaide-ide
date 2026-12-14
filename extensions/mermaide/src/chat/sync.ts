// Keeps every chat view (the sidebar view and the editor tab, R1.5) in step with the one
// ChatStore. Ops are batched every 16 ms (design: "SSE events are batched every 16 ms before
// relaying to webviews") and numbered: a view that sees a gap in the numbers, or loads late,
// asks for a snapshot. Only one view announces streaming text to screen readers, the one the
// user focused last, so two open views don't read the same paragraph twice.
import { MAX_REFERENCES, type ChatOp, type ChatReferenceChip, type ChatRequest } from "@mermaide/protocol";
import type { ChatEndpoint, WebviewPort } from "../bridge/relay.ts";
import type { ChatComposer, ComposerRequest } from "./composer.ts";
import type { CallResult, ChatStore } from "./store.ts";

export const BATCH_MS = 16;

interface View {
  readonly visible: () => boolean;
}

/** Merge consecutive appends to the same message, so a batch carries each message's new text once. */
export function coalesce(pending: ChatOp[], op: ChatOp): void {
  const last = pending.at(-1);
  if (op.op === "append" && last?.op === "append" && last.id === op.id) pending[pending.length - 1] = { op: "append", id: op.id, text: last.text + op.text };
  else if (op.op === "appendReasoning" && last?.op === "appendReasoning" && last.id === op.id) pending[pending.length - 1] = { op: "appendReasoning", id: op.id, text: last.text + op.text };
  else pending.push(op);
}

export class ChatSync implements ChatEndpoint {
  readonly #store: ChatStore;
  readonly #views = new Map<WebviewPort, View>();
  readonly #batchMs: number;
  #rev = 0;
  #pending: ChatOp[] = [];
  #timer: ReturnType<typeof setTimeout> | undefined;
  #focused: WebviewPort | undefined;
  #announcer: WebviewPort | undefined;
  readonly #stop: () => void;
  readonly #composer: ChatComposer | undefined;
  readonly #openLink: ((href: string) => Promise<CallResult>) | undefined;
  /** References from the editor (R35.1) waiting for a chat view to show them. */
  #composing: ChatReferenceChip[] = [];

  constructor(store: ChatStore, options: { readonly batchMs?: number; readonly composer?: ChatComposer; readonly openLink?: (href: string) => Promise<CallResult> } = {}) {
    this.#store = store;
    this.#composer = options.composer;
    this.#openLink = options.openLink;
    this.#batchMs = options.batchMs ?? BATCH_MS;
    this.#stop = store.onOps((ops) => {
      for (const op of ops) coalesce(this.#pending, op);
      this.#timer ??= setTimeout(() => this.flush(), this.#batchMs);
    });
  }

  get rev(): number {
    return this.#rev;
  }

  /** Add a chat view. `visible` says whether it's on screen now. Returns the function that removes it. */
  attach(port: WebviewPort, view: View): () => void {
    this.#views.set(port, view);
    this.visibilityChanged();
    return () => {
      this.#views.delete(port);
      if (this.#focused === port) this.#focused = undefined;
      this.visibilityChanged();
    };
  }

  receive(port: WebviewPort, message: ChatRequest): void {
    if (!this.#views.has(port)) return;
    switch (message.type) {
      case "chat.openLink":
        void (this.#openLink?.(message.href) ?? Promise.resolve({ ok: false as const, error: { status: 403, code: "forbidden", message: "Workspace links are unavailable." } })).then((result) => { if (this.#views.has(port)) void port.postMessage({ type: "result", id: message.id, result }); }, () => { if (this.#views.has(port)) void port.postMessage({ type: "result", id: message.id, result: { ok: false, error: { status: 409, code: "conflict", message: "The workspace link could not be opened." } } }); });
        break;
      case "chat.sync":
        // Relay what's pending first, so the snapshot and the next patch line up.
        this.flush();
        void port.postMessage({ type: "chat.snapshot", snapshot: { ...this.#store.state, rev: this.#rev } });
        void port.postMessage({ type: "chat.announcer", announce: this.#announcer === port });
        this.#deliver(port);
        break;
      case "chat.select":
        void this.#store.select(message.sessionId);
        break;
      case "chat.focus":
        this.#focused = port;
        this.visibilityChanged();
        break;
      case "chat.send":
      case "chat.pickReference":
      case "chat.updateSession":
      case "chat.openInCli":
      case "chat.export":
      case "chat.newSession":
      case "chat.answerAttention":
      case "chat.revert":
      case "chat.unrevert":
        void this.#compose(port, message);
        break;
      default: {
        const _exhaustive: never = message;
        return _exhaustive;
      }
    }
  }

  /** Run a composer request and post its result to the view that asked; a thrown error becomes an error result. */
  async #compose(port: WebviewPort, message: ComposerRequest): Promise<void> {
    const id = "id" in message ? message.id : undefined;
    let result: CallResult | undefined;
    try {
      result = this.#composer ? await this.#composer.handle(message, sessionId => {
        if (this.#views.has(port)) void port.postMessage({ type: "chat.bindDraft", sessionId });
      }) : { ok: false, error: { status: 503, code: "unavailable", message: "The chat can't send messages without the Agent Core." } };
    } catch (error) {
      result = { ok: false, error: { status: 0, code: "internal", message: error instanceof Error ? error.message : String(error) } };
    }
    if (id !== undefined && result && this.#views.has(port)) void port.postMessage({ type: "result", id, result });
  }

  /**
   * Put references from the editor into a composer (R35.1): the focused view's if it's on screen,
   * else the first visible one's. With none on screen they wait for the next view to show or load.
   * Pending ops go first, so a new session reaches the view before the references do.
   */
  compose(references: readonly ChatReferenceChip[]): void {
    this.flush();
    const same = (a: ChatReferenceChip, b: ChatReferenceChip) => a.kind === b.kind && a.source === b.source && a.range?.startLine === b.range?.startLine && a.range?.endLine === b.range?.endLine;
    for (const chip of references) if (!this.#composing.some((waiting) => same(waiting, chip))) this.#composing.push(chip);
    this.#composing = this.#composing.slice(-MAX_REFERENCES);
    this.#deliver(this.#announcer);
  }

  #deliver(port: WebviewPort | undefined): void {
    if (!port || this.#composing.length === 0) return;
    const references = this.#composing;
    this.#composing = [];
    void port.postMessage({ type: "chat.compose", references });
  }

  /** Relay pending ops now. */
  flush(): void {
    clearTimeout(this.#timer);
    this.#timer = undefined;
    if (this.#pending.length === 0) return;
    const ops = this.#pending;
    this.#pending = [];
    const base = this.#rev;
    this.#rev++;
    for (const port of this.#views.keys()) void port.postMessage({ type: "chat.patch", base, rev: this.#rev, ops });
  }

  /** Re-pick the announcing view: the last focused one if it's visible, else the first visible one. */
  visibilityChanged(): void {
    const visible = [...this.#views].filter(([, view]) => view.visible()).map(([port]) => port);
    const next = this.#focused && visible.includes(this.#focused) ? this.#focused : visible[0];
    if (next === this.#announcer) return;
    const previous = this.#announcer;
    this.#announcer = next;
    if (previous && this.#views.has(previous)) void previous.postMessage({ type: "chat.announcer", announce: false });
    if (next) void next.postMessage({ type: "chat.announcer", announce: true });
    this.#deliver(next);
  }

  dispose(): void {
    clearTimeout(this.#timer);
    this.#stop();
    this.#views.clear();
  }
}
