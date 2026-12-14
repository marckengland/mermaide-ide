import type { BoardActivity, ToolCallStatus } from "@mermaide/protocol";

/** Metadata only. Polling a snapshot is deliberately not evidence of progress. */
export class WorkerActivity {
  readonly #now: () => number;
  readonly #timeout: number;
  #turn: string | null = null;
  #last = 0;
  #kind: BoardActivity["kind"] = "idle";
  #tools = new Map<string, string>();
  #stalled = false;
  #episode = 0;

  constructor(options: { now?: () => number; timeout?: number } = {}) {
    this.#now = options.now ?? Date.now;
    this.#timeout = options.timeout ?? 60_000;
  }

  begin(turn: string): void {
    if (this.#turn === turn) return;
    this.#turn = turn;
    this.#tools.clear();
    this.#kind = "working";
    this.#last = this.#now();
    this.#stalled = false;
  }

  progress(turn: string): void {
    if (turn !== this.#turn) return;
    this.#last = this.#now();
    this.#stalled = false;
    this.#kind = "working";
  }

  syncTools(turn: string, tools: readonly { id: string; name: string }[]): void {
    if (turn !== this.#turn) return;
    this.#tools.clear();
    for (const tool of tools.slice(0, 100)) this.#tools.set(tool.id, /^[A-Za-z0-9_.:-]{1,100}$/.test(tool.name) ? tool.name : "tool");
    this.#kind = "working";
  }

  tool(turn: string, id: string, name: string, status: ToolCallStatus): void {
    if (turn !== this.#turn) return;
    this.progress(turn);
    if (status === "running") {
      if (this.#tools.size < 100 || this.#tools.has(id)) this.#tools.set(id, /^[A-Za-z0-9_.:-]{1,100}$/.test(name) ? name : "tool");
    } else this.#tools.delete(id);
    if (status === "awaiting_approval") this.#kind = "permission";
    if (status === "awaiting_answer") this.#kind = "question";
  }

  waiting(turn: string, kind: "permission" | "question" | "budget" | "verification"): void {
    if (turn !== this.#turn) return;
    this.#kind = kind;
  }

  disconnected(): void { this.#kind = "disconnected"; }

  finish(turn?: string): void {
    if (turn !== undefined && turn !== this.#turn) return;
    this.#kind = "idle";
    this.#tools.clear();
    this.#stalled = false;
  }

  snapshot(): BoardActivity {
    const tool = this.#kind === "working" ? this.#tools.values().next().value : undefined;
    return {
      kind: tool ? "tool" : this.#kind, operation: tool ?? null,
      silentMs: Math.max(0, Math.trunc(this.#now() - this.#last)), stalled: !tool && this.#kind === "working" && this.#stalled, episode: this.#episode,
    };
  }

  tick(): boolean {
    const state = this.snapshot();
    if (state.kind !== "working" || state.stalled || state.silentMs < this.#timeout) return false;
    this.#stalled = true;
    this.#episode += 1;
    return true;
  }
}
