// The Changes view's model (design: "Review, diffs, and checkpoints"; R1.7): the chat's session's
// checkpointed turns with the hunks still to review, kept current from the Core's events, and the
// accept and reject actions. No VS Code APIs here, so it runs in tests against a real Core.
import { SessionChanges, SnapshotFile, TurnChanges, type EventEnvelope, type ReviewFile, type ReviewHunk } from "@mermaide/protocol";
import { z } from "zod";
import type { CallResult, CoreCall } from "../chat/store.ts";

/** Events that can change what's reviewable: a checkpoint or decision, a rewind, a tool call finishing, a turn settling. */
const SessionEvent = z.object({ sessionId: z.string() });
const ToolCallEvent = z.object({ sessionId: z.string(), status: z.string() });
const TurnStateEvent = z.object({ sessionId: z.string(), to: z.string() });
const SETTLED = new Set(["completed", "failed", "interrupted", "awaiting_review", "awaiting_user"]);
const FINISHED_CALL = new Set(["completed", "failed", "aborted", "interrupted"]);

export const REFRESH_DELAY_MS = 150;

/** A hunk with the turn and file it belongs to. */
export interface HunkRef {
  readonly sessionId: string;
  readonly turnId: string;
  readonly path: string;
  readonly hunk: ReviewHunk;
}

export type Decision = "accept" | "reject";

/** The lines of the file on disk a hunk marks (0-based): what it added, or where it deleted. */
export function markedLines(hunk: ReviewHunk): number[] {
  if (hunk.whole) return [0];
  const out = new Set<number>();
  // 1-based number of the next line on disk (a zero-length range starts at the line before it).
  let line = hunk.newLines === 0 ? hunk.newStart + 1 : hunk.newStart;
  for (const text of hunk.lines) {
    // An added line is marked itself; deleted lines mark the line now in their place.
    if (text.startsWith("+") || text.startsWith("-")) out.add(Math.max(0, line - 1));
    if (text.startsWith("+") || text.startsWith(" ")) line++;
  }
  return [...out].sort((a, b) => a - b);
}

/** The line a hunk's CodeLens sits on (0-based): its first changed line on disk. */
export function anchorLine(hunk: ReviewHunk): number {
  return markedLines(hunk)[0] ?? 0;
}

export class ChangesModel {
  readonly #call: CoreCall;
  readonly #onLog: (line: string) => void;
  readonly #listeners = new Set<() => void>();
  #sessionId: string | null = null;
  #turns: readonly TurnChanges[] = [];
  #loaded = false;
  #timer: ReturnType<typeof setTimeout> | undefined;
  #generation = 0;
  /** The turn whose diff was opened last for each file, so that diff's hunks are the ones shown in the editor. */
  readonly #focus = new Map<string, string>();

  constructor(options: { readonly call: CoreCall; readonly onLog?: (line: string) => void }) {
    this.#call = options.call;
    this.#onLog = options.onLog ?? (() => undefined);
  }

  get sessionId(): string | null {
    return this.#sessionId;
  }

  /** Newest first. */
  get turns(): readonly TurnChanges[] {
    return this.#turns;
  }

  get loaded(): boolean {
    return this.#loaded;
  }

  onChange(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  #changed(): void {
    for (const listener of this.#listeners) listener();
  }

  /** Follow the chat's session. */
  setSession(sessionId: string | null): void {
    if (sessionId === this.#sessionId) return;
    this.#sessionId = sessionId;
    this.#turns = [];
    this.#loaded = false;
    this.#focus.clear();
    this.#changed();
    void this.refresh();
  }

  /** Apply a Core event: anything that can change the session's reviewable changes refreshes them, debounced. */
  handle(event: EventEnvelope): void {
    const session = SessionEvent.safeParse(event.data);
    if (!session.success || session.data.sessionId !== this.#sessionId) return;
    switch (event.type) {
      case "mermaide.review":
      case "session.reverted":
        this.#schedule();
        return;
      case "turn.tool_call": {
        const data = ToolCallEvent.safeParse(event.data);
        if (data.success && FINISHED_CALL.has(data.data.status)) this.#schedule();
        return;
      }
      case "turn.state": {
        const data = TurnStateEvent.safeParse(event.data);
        if (data.success && SETTLED.has(data.data.to)) this.#schedule();
        return;
      }
      default:
        return;
    }
  }

  #schedule(): void {
    clearTimeout(this.#timer);
    this.#timer = setTimeout(() => void this.refresh(), REFRESH_DELAY_MS);
  }

  async refresh(): Promise<void> {
    clearTimeout(this.#timer);
    this.#timer = undefined;
    const sessionId = this.#sessionId;
    const mine = ++this.#generation;
    if (!sessionId) return;
    const result = await this.#call("listChanges", { params: { id: sessionId } });
    if (mine !== this.#generation || sessionId !== this.#sessionId) return;
    const parsed = result.ok ? SessionChanges.safeParse(result.value) : undefined;
    if (!parsed?.success) {
      this.#onLog(`[changes] couldn't load the changes of ${sessionId}: ${result.ok ? "unexpected response" : result.error.message}`);
      this.#turns = [];
    } else this.#turns = parsed.data.turns;
    this.#loaded = true;
    this.#changed();
  }

  turn(turnId: string): TurnChanges | undefined {
    return this.#turns.find((turn) => turn.turnId === turnId);
  }

  file(turnId: string, path: string): ReviewFile | undefined {
    return this.turn(turnId)?.files.find((file) => file.path === path);
  }

  /** The newest turn with hunks still to review. */
  get pendingTurn(): TurnChanges | undefined {
    return this.#turns.find((turn) => turn.pending > 0);
  }

  /** The user opened this turn's diff of `path`: its hunks are the ones the editor shows. */
  focus(turnId: string, path: string): void {
    this.#focus.set(path, turnId);
    this.#changed();
  }

  /**
   * The hunks to show in an editor of `path` (workspace-relative): those of the turn whose diff
   * was opened last, else of the oldest turn with hunks there (its diff covers the later ones).
   */
  hunksFor(path: string): readonly HunkRef[] {
    const focused = this.#focus.get(path);
    const withFile = this.#turns.filter((turn) => turn.files.some((file) => file.path === path && file.hunks.length > 0));
    const pick = withFile.find((turn) => turn.turnId === focused) ?? withFile.at(-1);
    const file = pick?.files.find((candidate) => candidate.path === path);
    if (!pick || !file) return [];
    return file.hunks.map((hunk) => ({ sessionId: pick.sessionId, turnId: pick.turnId, path, hunk }));
  }

  /** The hunk under a line of `path` (0-based), if any. */
  hunkAt(path: string, line: number): HunkRef | undefined {
    return this.hunksFor(path).find(({ hunk }) => {
      if (hunk.whole) return true;
      const marks = markedLines(hunk);
      const first = Math.min(anchorLine(hunk), ...marks);
      const last = Math.max(anchorLine(hunk), ...marks);
      return line >= first && line <= last;
    });
  }

  /** Every path with hunks to review, and the lines to mark in each. */
  get marked(): ReadonlyMap<string, readonly number[]> {
    const out = new Map<string, number[]>();
    for (const turn of this.#turns) for (const file of turn.files) if (file.hunks.length > 0 && !out.has(file.path)) out.set(file.path, this.hunksFor(file.path).flatMap(({ hunk }) => markedLines(hunk)));
    return out;
  }

  #apply(result: CallResult): CallResult {
    if (!result.ok) return result;
    const parsed = TurnChanges.safeParse(result.value);
    if (!parsed.success) return { ok: false, error: { status: 0, code: "invalid_response", message: parsed.error.message } };
    const next = parsed.data;
    this.#turns = this.#turns.map((turn) => (turn.turnId === next.turnId ? next : turn));
    this.#changed();
    // Other turns' diffs of the same files may have changed too.
    this.#schedule();
    return { ok: true, value: next };
  }

  async decide(ref: Pick<HunkRef, "sessionId" | "turnId" | "hunk">, decision: Decision): Promise<CallResult> {
    const params = { id: ref.sessionId, turn: ref.turnId, hunk: ref.hunk.id };
    const result = await this.#call(decision === "accept" ? "acceptHunk" : "rejectHunk", { params });
    if (!result.ok && result.error.status === 409) void this.refresh();
    return this.#apply(result);
  }

  async decideAll(sessionId: string, turnId: string, decision: Decision): Promise<CallResult> {
    const result = await this.#call(decision === "accept" ? "acceptAllChanges" : "rejectAllChanges", { params: { id: sessionId, turn: turnId } });
    if (!result.ok && result.error.status === 409) void this.refresh();
    return this.#apply(result);
  }

  /** A file's review base (the left side of the diff): null when it didn't exist. */
  async snapshot(sessionId: string, turnId: string, path: string): Promise<{ readonly ok: true; readonly value: SnapshotFile } | { readonly ok: false; readonly message: string }> {
    const result = await this.#call("getSnapshotFile", { params: { id: sessionId, turn: turnId }, query: { path } });
    if (!result.ok) return { ok: false, message: result.error.message };
    const parsed = SnapshotFile.safeParse(result.value);
    return parsed.success ? { ok: true, value: parsed.data } : { ok: false, message: parsed.error.message };
  }

  dispose(): void {
    clearTimeout(this.#timer);
    this.#listeners.clear();
  }
}
