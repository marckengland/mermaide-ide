// Change review and checkpoints (design: "Review, diffs, and checkpoints"; R1.7, R2.3, R11).
//
// Edits go to disk right away. Before a turn's first edit the Core snapshots the workspace in the
// shadow git repository, and review then compares each file the turn edited, from its review base
// (the checkpoint, plus whatever the user accepted since) to what's on disk now:
// - accepting a hunk applies it to the review base, so it leaves the diff;
// - rejecting a hunk applies its reverse to the file on disk;
// - "Restore to here" puts the files back from the checkpoints and hides the later turns, and
//   "Undo restore" brings both back from a safety snapshot taken first.
import { lstat, mkdir, readFile, readlink, rm, writeFile } from "node:fs/promises";
import { lstatSync, readFileSync, readlinkSync } from "node:fs";
import { createHash, randomBytes } from "node:crypto";
import path from "node:path";
import { pathBelow } from "@mermaide/policy";
import { err, ok, RevertRequest, type ReviewFile, type Result, type Session, type SessionChanges, type SessionId, type SnapshotFile, type TurnChanges, type TurnId, type TurnState } from "@mermaide/protocol";
import { applyHunks, diffFile, HunkConflictError, isBinary, reverseHunks, SnapshotError, type FileChange, type Hunk, type Snapshot } from "@mermaide/snapshot";
import { StoreError, type CheckpointRecord, type ReviewBaseRecord, type SessionStore, type TurnRecord, type TurnStore } from "@mermaide/storage";
import type { ReviewGate } from "../attention.ts";
import type { EngineError } from "../errors.ts";
import type { EngineEvent, EventBus } from "../events.ts";

/** Start of the error a turn fails with when its checkpoint couldn't be saved. */
export const CHECKPOINT_FAILED = "Mermaide couldn't save a checkpoint before this turn's first edit, so the edit didn't run";
/** Turns listed in the Changes view, newest first. */
const MAX_LISTED_TURNS = 20;

/** How the hunks of a Supervised turn were decided, once none is left (R2.3). */
export interface HunkOutcome {
  readonly accepted: number;
  readonly rejected: number;
  /** Files with at least one rejected hunk. */
  readonly rejectedFiles: readonly string[];
}

/** What review needs from the turn engine. */
export interface ReviewHost {
  /** The turn that holds the session (running, queued, or waiting), if any. */
  holdingTurn(sessionId: SessionId): { readonly turnId: TurnId; readonly state: TurnState } | null;
  /** The files the turn's tool calls changed, as they reported them. */
  editedFiles(turnId: TurnId): readonly string[];
  /** A Supervised turn's last hunk was decided: finish its review. */
  hunksDecided(turnId: TurnId, outcome: HunkOutcome): void;
}

/** What the turn engine calls before a turn's first edit (the pipeline's "snapshot and journal" step). */
export interface TurnCheckpoints {
  beforeEdit(input: { readonly sessionId: SessionId; readonly turnId: TurnId }): Promise<Result<void, EngineError>>;
  /** Per-command baseline. The turn's original checkpoint remains the undo target. */
  beginShellReview?(): Promise<() => Promise<readonly string[]>>;
  /** Whether the session's files are being restored, so no turn may start. */
  restoring(sessionId: SessionId): boolean;
}

export type CheckpointSource = { readonly snapshot: Snapshot } | { readonly unavailable: string };

export interface ChangeReviewDeps {
  readonly turns: TurnStore;
  readonly sessions: SessionStore;
  readonly events: EventBus;
  readonly clock: () => number;
  readonly checkpoints: CheckpointSource;
  readonly reviewed?: (input: { readonly sessionId: SessionId; readonly turnId: TurnId; readonly decision: "accepted" | "rejected" }) => void;
  readonly log?: (message: string, data: Record<string, unknown>) => void;
}

/** A file as review sees it: its bytes (null when there's no file), and whether it's a symlink. */
interface Side {
  readonly data: Buffer | null;
  readonly link: boolean;
  /** A review base the user accepted: it holds content only, so a symlink is compared by its target. */
  readonly accepted?: boolean;
}

interface Computed {
  readonly changes: readonly FileChange[];
  readonly skipped: readonly string[];
  readonly bases: ReadonlyMap<string, Side>;
  readonly disks: ReadonlyMap<string, Side>;
}

const clip = (text: string, max: number) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);
const conflict = (message: string): Result<never, EngineError> => err({ kind: "conflict", message });
const toReviewFile = (change: FileChange): ReviewFile => ({ path: change.path, status: change.status, binary: change.binary, additions: change.additions, deletions: change.deletions, hunks: change.hunks.map((hunk) => ({ ...hunk, lines: [...hunk.lines] })) });

export class ChangeReview implements ReviewGate, TurnCheckpoints {
  readonly #turns: TurnStore;
  readonly #sessions: SessionStore;
  readonly #events: EventBus;
  readonly #reviewed: ChangeReviewDeps["reviewed"];
  readonly #clock: () => number;
  readonly #snapshot: Snapshot | undefined;
  readonly #unavailable: string;
  readonly #log: (message: string, data: Record<string, unknown>) => void;
  #host: ReviewHost | undefined;
  /** Work on a session's files runs one at a time: decisions, rewinds, and their undo. */
  readonly #queues = new Map<SessionId, Promise<void>>();
  readonly #reverting = new Set<SessionId>();
  /** Post-edit fingerprints are process-local; unknown provenance must never authorize a rejection. */
  readonly #postEdits = new Map<TurnId, Map<string, string>>();

  constructor(deps: ChangeReviewDeps) {
    this.#turns = deps.turns;
    this.#sessions = deps.sessions;
    this.#events = deps.events;
    this.#reviewed = deps.reviewed;
    this.#clock = deps.clock;
    if ("snapshot" in deps.checkpoints) {
      this.#snapshot = deps.checkpoints.snapshot;
      this.#unavailable = "";
    } else {
      this.#snapshot = undefined;
      this.#unavailable = deps.checkpoints.unavailable;
    }
    this.#log = deps.log ?? (() => undefined);
    this.#events.subscribe((event) => {
      if (event.type !== "turn.tool_call") return;
      const data = event.data as Extract<EngineEvent, { type: "turn.tool_call" }>["data"];
      if (data.status !== "completed" && data.status !== "failed") return;
      // The call is journaled before this synchronous event, before another turn can run.
      const turnId = data.turnId as TurnId;
      const call = this.#turns.toolCallsForTurn(turnId).find((row) => row.id === data.toolCallId);
      if (call) this.#rememberEdits(turnId, call.editedFiles);
    });
  }

  attach(host: ReviewHost): void {
    this.#host = host;
  }

  get available(): boolean {
    return this.#snapshot !== undefined;
  }

  #now(): string {
    return new Date(this.#clock()).toISOString();
  }

  #serial<T>(sessionId: SessionId, run: () => Promise<T>): Promise<T> {
    const previous = this.#queues.get(sessionId) ?? Promise.resolve();
    const next = previous.then(run);
    const tail = next.then(
      () => undefined,
      () => undefined,
    );
    this.#queues.set(sessionId, tail);
    void tail.then(() => {
      if (this.#queues.get(sessionId) === tail) this.#queues.delete(sessionId);
    });
    return next;
  }

  async #guarded<T>(run: () => Promise<Result<T, EngineError>>): Promise<Result<T, EngineError>> {
    try {
      return await run();
    } catch (error) {
      if (error instanceof StoreError) return err({ kind: "storage", message: error.message });
      if (error instanceof SnapshotError) return err({ kind: "unavailable", message: `Checkpoints aren't readable right now: ${error.message}` });
      if (error instanceof HunkConflictError) return conflict("The file changed since this diff was taken. Refresh the Changes view and try again.");
      throw error;
    }
  }

  // ── The turn engine's side ──────────────────────────────────────────────────────

  restoring(sessionId: SessionId): boolean {
    return this.#reverting.has(sessionId);
  }

  async beginShellReview(): Promise<() => Promise<readonly string[]>> {
    const snapshot = this.#snapshot;
    if (!snapshot) throw new Error("Shell review needs an available checkpoint.");
    const before = await snapshot.track({ strict: true });
    return () => snapshot.changedPaths(before);
  }

  /** Snapshot the workspace before the turn's first edit. Once per turn; a resumed turn keeps its first checkpoint. */
  async beforeEdit({ sessionId, turnId }: { readonly sessionId: SessionId; readonly turnId: TurnId }): Promise<Result<void, EngineError>> {
    if (this.#turns.getCheckpoint(turnId)) return ok(undefined);
    const snapshot = this.#snapshot;
    if (!snapshot) return err({ kind: "unavailable", message: `${CHECKPOINT_FAILED}: ${this.#unavailable}` });
    try {
      const tree = await snapshot.track();
      this.#turns.insertCheckpoint({ turnId, sessionId, tree, createdAt: this.#now() });
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      this.#log("checkpoint failed", { sessionId, turnId, reason });
      return err({ kind: "unavailable", message: `${CHECKPOINT_FAILED}: ${reason}` });
    }
    this.#events.emit({ type: "mermaide.review", data: { sessionId, turnId } });
    return ok(undefined);
  }

  /** The review card's Reject (R2.3): undo every change of the turn still to review. */
  async reject({ sessionId, turnId }: { readonly sessionId: SessionId; readonly turnId: TurnId; readonly files: readonly string[] }): Promise<Result<void, EngineError>> {
    const done = await this.#serial(sessionId, () => this.#guarded(() => this.#decide({ sessionId, turnId, pick: "all", decision: "rejected", settle: false })));
    return done.ok ? ok(undefined) : done;
  }

  /**
   * The turn's changes were approved (explicitly, or by the next message): what's on disk now
   * becomes each file's review base, so the Changes view shows the turn as reviewed. Synchronous,
   * so it reads the files before the next turn can change them.
   */
  approved({ turnId }: { readonly sessionId: SessionId; readonly turnId: TurnId }): void {
    const snapshot = this.#snapshot;
    if (!snapshot || !this.#turns.getCheckpoint(turnId)) return;
    const at = this.#now();
    try {
      this.#turns.transaction(() => {
        for (const rel of this.#files(turnId)) {
          const disk = readSideSync(path.join(snapshot.worktree, rel));
          if (disk === "directory") continue;
          this.#turns.setReviewBase({ turnId, path: rel, content: disk.data, at });
        }
      });
    } catch (error) {
      this.#log("couldn't mark approved changes reviewed", { turnId, reason: error instanceof Error ? error.message : String(error) });
    }
  }

  // ── Reading ─────────────────────────────────────────────────────────────────────

  /** The turn's edited files, workspace-relative with forward slashes, once each. Paths outside the workspace are left out. */
  #files(turnId: TurnId): string[] {
    const root = this.#snapshot?.worktree;
    const out = new Set<string>();
    for (const file of this.#host?.editedFiles(turnId) ?? []) {
      if (!root) {
        out.add(file.replaceAll("\\", "/"));
        continue;
      }
      const rel = pathBelow(root, path.resolve(root, file));
      if (rel === undefined || rel === "") continue;
      out.add(rel);
    }
    return [...out];
  }

  #rememberEdits(turnId: TurnId, files: readonly string[]): void {
    const root = this.#snapshot?.worktree;
    if (!root) return;
    const known = this.#postEdits.get(turnId) ?? new Map<string, string>();
    this.#postEdits.set(turnId, known);
    for (const file of files) {
      const rel = pathBelow(root, path.resolve(root, file));
      if (rel === undefined || rel === "") continue;
      known.delete(rel);
      try {
        const side = readSideSync(path.join(root, rel));
        if (side !== "directory") known.set(rel, fingerprint(side));
      } catch (error) {
        this.#log("couldn't record the post-edit baseline", { turnId, path: rel, reason: error instanceof Error ? error.message : String(error) });
      }
    }
  }

  #turn(sessionId: SessionId, turnId: TurnId): Result<TurnRecord, EngineError> {
    const turn = this.#turns.getTurn(turnId);
    if (!turn || turn.sessionId !== sessionId) return err({ kind: "not_found", message: `No turn ${turnId} in session ${sessionId}` });
    return ok(turn);
  }

  async #base(checkpoint: CheckpointRecord, rel: string, bases: ReadonlyMap<string, ReviewBaseRecord>): Promise<Side> {
    const accepted = bases.get(rel);
    if (accepted) return { data: accepted.content, link: false, accepted: true };
    const shown = await this.#snapshot?.show(checkpoint.tree, rel);
    if (!shown) return { data: null, link: false };
    return { data: shown.data, link: shown.mode === "120000" };
  }

  async #compute(turn: TurnRecord, checkpoint: CheckpointRecord): Promise<Computed> {
    const snapshot = this.#snapshot;
    const files = this.#files(turn.id);
    if (!snapshot || files.length === 0) return { changes: [], skipped: snapshot ? [] : files, bases: new Map(), disks: new Map() };
    const excluded = await snapshot.excluded(checkpoint.tree, files);
    const accepted = new Map(this.#turns.reviewBases(turn.id).map((base) => [base.path, base]));
    const changes: FileChange[] = [];
    const skipped: string[] = [];
    const bases = new Map<string, Side>();
    const disks = new Map<string, Side>();
    for (const rel of files) {
      if (excluded.has(rel)) {
        skipped.push(rel);
        continue;
      }
      const disk = await readSide(path.join(snapshot.worktree, rel));
      if (disk === "directory") continue;
      const base = await this.#base(checkpoint, rel, accepted);
      bases.set(rel, base);
      disks.set(rel, disk);
      const same = (base.link === disk.link || base.accepted === true) && (base.data === null ? disk.data === null : disk.data !== null && base.data.equals(disk.data));
      if (same) continue;
      const change = diffFile(rel, base.data, disk.data, { whole: base.link || disk.link });
      if (change) changes.push(change);
    }
    return { changes, skipped, bases, disks };
  }

  async #changes(turn: TurnRecord): Promise<{ readonly view: TurnChanges; readonly computed: Computed | undefined }> {
    const checkpoint = this.#turns.getCheckpoint(turn.id);
    const base = { sessionId: turn.sessionId, turnId: turn.id, ordinal: turn.ordinal, prompt: clip(turn.prompt, 200), state: turn.state };
    if (!checkpoint || !this.#snapshot) return { view: { ...base, checkpoint: false, files: [], skipped: this.#files(turn.id), pending: 0 }, computed: undefined };
    const computed = await this.#compute(turn, checkpoint);
    const files = computed.changes.map(toReviewFile);
    return { view: { ...base, checkpoint: true, files, skipped: [...computed.skipped], pending: files.reduce((total, file) => total + file.hunks.length, 0) }, computed };
  }

  turnChanges(sessionId: SessionId, turnId: TurnId): Promise<Result<TurnChanges, EngineError>> {
    return this.#guarded(async () => {
      const turn = this.#turn(sessionId, turnId);
      if (!turn.ok) return turn;
      return ok((await this.#changes(turn.value)).view);
    });
  }

  /** A process-local tool-output fingerprint, never reconstructed from later edits or accepted review bases. */
  sourceOutputIdentity(sessionId: SessionId, turnId: TurnId): string | null {
    const owner = this.#turns.getTurn(turnId), snapshot = this.#snapshot, known = this.#postEdits.get(turnId);
    if (!owner || owner.sessionId !== sessionId || owner.revertedBy !== null || !snapshot || !known || this.#turns.reviewBases(turnId).length || this.#turns.hunkDecisions(turnId).length) return null;
    const files = this.#files(turnId).sort();
    if (!files.length || files.length > 50 || files.length !== known.size) return null;
    const outputs: [string, string][] = [];
    try {
      for (const file of files) {
        const absolute = path.join(snapshot.worktree, file);
        try { const stat = lstatSync(absolute); if (!stat.isFile() || stat.size > 64_000) return null; }
        catch (error) { if (typeof error !== "object" || error === null || !("code" in error) || error.code !== "ENOENT") return null; }
        const side = readSideSync(absolute); if (side === "directory") return null;
        const current = fingerprint(side); if (current !== known.get(file)) return null;
        outputs.push([file, current]);
      }
      return createHash("sha256").update(JSON.stringify({ checkpoint: this.#turns.getCheckpoint(turnId)?.tree, outputs })).digest("hex");
    } catch { return null; }
  }

  /** The sampled diff is computed from immutable checkpoint bytes and attested tool-owned outputs. */
  samplingChanges(sessionId: SessionId, turnId: TurnId): Promise<Result<{ changes: TurnChanges; identity: string }, EngineError>> {
    return this.#guarded(async () => {
      const identity = this.sourceOutputIdentity(sessionId, turnId), turn = this.#turns.getTurn(turnId);
      if (!identity || !turn) return conflict("The original tool-owned output is unavailable for sampling.");
      const result = await this.#changes(turn), known = this.#postEdits.get(turnId);
      if (!result.computed || identity !== this.sourceOutputIdentity(sessionId, turnId) || !known) return conflict("The sampling source changed.");
      for (const [file, side] of result.computed.disks) if (known.get(file) !== fingerprint(side)) return conflict("The computed diff is not the tool-owned output.");
      return ok({ changes: result.view, identity });
    });
  }

  /** The session's checkpointed turns that aren't hidden by a rewind, newest first. */
  listChanges(sessionId: SessionId): Promise<Result<SessionChanges, EngineError>> {
    return this.#guarded(async () => {
      if (!this.#sessions.get(sessionId)) return err({ kind: "not_found", message: `No session ${sessionId}` });
      const turns = this.#turns
        .checkpointsForSession(sessionId)
        .map((checkpoint) => this.#turns.getTurn(checkpoint.turnId))
        .filter((turn): turn is TurnRecord => turn !== undefined && turn.revertedBy === null)
        .reverse()
        .slice(0, MAX_LISTED_TURNS);
      const views: TurnChanges[] = [];
      for (const turn of turns) views.push((await this.#changes(turn)).view);
      return ok({ sessionId, turns: views });
    });
  }

  /** A file's review base, for the left side of the diff editor. */
  snapshotFile(sessionId: SessionId, turnId: TurnId, file: string): Promise<Result<SnapshotFile, EngineError>> {
    return this.#guarded(async () => {
      const turn = this.#turn(sessionId, turnId);
      if (!turn.ok) return turn;
      const checkpoint = this.#turns.getCheckpoint(turnId);
      const snapshot = this.#snapshot;
      if (!checkpoint || !snapshot) return err({ kind: "not_found", message: `Turn ${turnId} has no checkpoint` });
      const key = pathBelow(snapshot.worktree, path.resolve(snapshot.worktree, file));
      if (key === undefined || key === "") return err({ kind: "invalid_input", message: "path: must be inside the workspace" });
      const base = await this.#base(checkpoint, key, new Map(this.#turns.reviewBases(turnId).map((row) => [row.path, row])));
      const binary = base.data !== null && isBinary(base.data);
      return ok({ path: key, exists: base.data !== null, binary, content: base.data === null || binary ? "" : base.data.toString("utf8") });
    });
  }

  // ── Deciding hunks ──────────────────────────────────────────────────────────────

  acceptHunk(sessionId: SessionId, turnId: TurnId, hunkId: string): Promise<Result<TurnChanges, EngineError>> {
    return this.#serial(sessionId, () => this.#guarded(() => this.#decide({ sessionId, turnId, pick: [hunkId], decision: "accepted", settle: true })));
  }

  rejectHunk(sessionId: SessionId, turnId: TurnId, hunkId: string): Promise<Result<TurnChanges, EngineError>> {
    return this.#serial(sessionId, () => this.#guarded(() => this.#decide({ sessionId, turnId, pick: [hunkId], decision: "rejected", settle: true })));
  }

  acceptAll(sessionId: SessionId, turnId: TurnId): Promise<Result<TurnChanges, EngineError>> {
    return this.#serial(sessionId, () => this.#guarded(() => this.#decide({ sessionId, turnId, pick: "all", decision: "accepted", settle: true })));
  }

  rejectAll(sessionId: SessionId, turnId: TurnId): Promise<Result<TurnChanges, EngineError>> {
    return this.#serial(sessionId, () => this.#guarded(() => this.#decide({ sessionId, turnId, pick: "all", decision: "rejected", settle: true })));
  }

  async #decide(input: { readonly sessionId: SessionId; readonly turnId: TurnId; readonly pick: readonly string[] | "all"; readonly decision: "accepted" | "rejected"; readonly settle: boolean }): Promise<Result<TurnChanges, EngineError>> {
    const { sessionId, turnId, pick, decision } = input;
    const snapshot = this.#snapshot;
    if (!snapshot) return err({ kind: "unavailable", message: `Checkpoints aren't available, so changes can't be reviewed here: ${this.#unavailable}` });
    const found = this.#turn(sessionId, turnId);
    if (!found.ok) return found;
    const turn = found.value;
    if (turn.revertedBy !== null) return conflict("This turn was undone by Restore to here. Undo the restore to review its changes.");
    const holder = this.#host?.holdingTurn(sessionId) ?? null;
    if (holder && holder.state !== "awaiting_review") return conflict("A turn is running in this session. Wait for it to finish, or stop it, before reviewing changes.");
    const checkpoint = this.#turns.getCheckpoint(turnId);
    if (!checkpoint) return err({ kind: "not_found", message: `Turn ${turnId} has no checkpoint, so its changes can't be reviewed` });

    const computed = await this.#compute(turn, checkpoint);
    const byId = new Map(computed.changes.flatMap((change) => change.hunks.map((hunk) => [hunk.id, { change, hunk }] as const)));
    const chosen = new Map<string, { change: FileChange; hunks: Hunk[] }>();
    if (pick === "all") {
      for (const change of computed.changes) chosen.set(change.path, { change, hunks: [...change.hunks] });
    } else {
      const logged = new Map(this.#turns.hunkDecisions(turnId).map((row) => [row.hunkId, row.decision]));
      for (const id of pick) {
        const hit = byId.get(id);
        if (!hit) {
          // Deciding the same hunk the same way again is fine (a double click, another surface).
          if (logged.get(id) === decision) continue;
          if (logged.has(id)) return conflict(`This change was already ${logged.get(id)}.`);
          return conflict("This change is no longer in the diff. Refresh the Changes view and try again.");
        }
        const entry = chosen.get(hit.change.path) ?? { change: hit.change, hunks: [] };
        entry.hunks.push(hit.hunk);
        chosen.set(hit.change.path, entry);
      }
    }

    if (decision === "rejected") {
      const known = this.#postEdits.get(turnId);
      // Check every selected file before writing any of them. A fresh diff alone cannot attribute
      // changes to this turn: it may also contain a later turn's work or manual editor changes.
      for (const rel of chosen.keys()) {
        const disk = computed.disks.get(rel);
        const current = readSideSync(path.join(snapshot.worktree, rel));
        const expected = known?.get(rel);
        if (!disk || expected === undefined || fingerprint(disk) !== expected || current === "directory" || fingerprint(current) !== expected) {
          return conflict("This file changed after the turn edited it, or its post-edit baseline is unavailable. Reject it manually to preserve later work.");
        }
      }
    }

    const at = this.#now();
    const log: { path: string; hunkId: string }[] = [];
    for (const { change, hunks } of chosen.values()) {
      const base = computed.bases.get(change.path) ?? { data: null, link: false };
      const disk = computed.disks.get(change.path) ?? { data: null, link: false };
      const whole = hunks.some((hunk) => hunk.whole);
      const file = path.join(snapshot.worktree, change.path);
      if (decision === "accepted") {
        // Accepting all of a deletion accepts "no file", not an empty one.
        const gone = disk.data === null && (whole || hunks.length === change.hunks.length);
        const content = gone ? null : whole ? disk.data : Buffer.from(applyHunks(base.data === null ? null : base.data.toString("utf8"), hunks), "utf8");
        this.#turns.setReviewBase({ turnId, path: change.path, content, at });
      } else if (whole) {
        await this.#restoreWhole(checkpoint, change.path, file);
      } else {
        const text = reverseHunks(disk.data === null ? null : disk.data.toString("utf8"), hunks);
        // A new file whose every hunk was rejected goes away, rather than staying as an empty file.
        if (base.data === null && text === "" && hunks.length === change.hunks.length) await rm(file, { force: true });
        else {
          await mkdir(path.dirname(file), { recursive: true });
          await writeFile(file, text);
        }
      }
      if (decision === "rejected") this.#rememberEdits(turnId, [change.path]);
      for (const hunk of hunks) log.push({ path: change.path, hunkId: hunk.id });
    }
    if (log.length > 0) {
      this.#turns.transaction(() => {
        for (const entry of log) this.#turns.recordHunkDecision({ turnId, hunkId: entry.hunkId, path: entry.path, decision, at });
      });
      this.#events.emit({ type: "mermaide.review", data: { sessionId, turnId } });
    }

    let after = await this.#changes(this.#turns.getTurn(turnId) ?? turn);
    // Supervised (R2.3): the review ends once every hunk is decided.
    if (input.settle && log.length > 0 && after.view.pending === 0 && after.view.state === "awaiting_review") {
      const decisions = this.#turns.hunkDecisions(turnId);
      const rejected = decisions.filter((row) => row.decision === "rejected");
      this.#host?.hunksDecided(turnId, { accepted: decisions.length - rejected.length, rejected: rejected.length, rejectedFiles: [...new Set(rejected.map((row) => row.path))] });
      after = await this.#changes(this.#turns.getTurn(turnId) ?? turn);
    }
    if (log.length > 0 && (decision === "rejected" || after.view.pending === 0)) this.#reviewed?.({ sessionId, turnId, decision });
    return ok(after.view);
  }

  /** Put a whole file back as its review base has it: an accepted copy, or the checkpoint's (through git, which keeps symlinks). */
  async #restoreWhole(checkpoint: CheckpointRecord, rel: string, file: string): Promise<void> {
    const accepted = this.#turns.reviewBases(checkpoint.turnId).find((row) => row.path === rel);
    if (accepted) {
      if (accepted.content === null) await rm(file, { force: true });
      else {
        await mkdir(path.dirname(file), { recursive: true });
        await rm(file, { force: true });
        await writeFile(file, accepted.content);
      }
      return;
    }
    const result = await this.#snapshot?.revert([{ hash: checkpoint.tree, files: [file] }]);
    if (result && result.failed.length > 0) throw new SnapshotError(`git couldn't restore ${rel}`);
  }

  // ── Rewind (R11.2) ───────────────────────────────────────────────────────────────

  /**
   * "Restore to here": put the files the turn and every later one changed back as they were
   * before it, and hide those turns from the chat and the model. A safety snapshot of the files
   * as they are now is taken first, so `unrevert` can bring them back.
   */
  revert(sessionId: SessionId, input: unknown): Promise<Result<Session, EngineError>> {
    const parsed = RevertRequest.safeParse(input ?? {});
    if (!parsed.success) return Promise.resolve(err({ kind: "invalid_input", message: parsed.error.issues.map((issue) => `${issue.path.join(".") || "body"}: ${issue.message}`).join("; ") }));
    const { turnId } = parsed.data;
    return this.#serial(sessionId, () =>
      this.#guarded(async () => {
        const found = this.#turn(sessionId, turnId);
        if (!found.ok) return found;
        const target = found.value;
        const pending = this.#turns.getRevert(sessionId);
        if (target.revertedBy !== null) {
          if (target.revertedBy === pending?.id) return this.#session(sessionId);
          return err({ kind: "not_found", message: `Turn ${turnId} was removed by an earlier restore` });
        }
        const holder = this.#host?.holdingTurn(sessionId) ?? null;
        if (holder) return conflict(holder.state === "awaiting_review" ? "Approve or reject the changes waiting for review before restoring." : "A turn is running in this session. Wait for it to finish, or stop it, before restoring.");
        // The turns to hide: this one and every later one, except those an earlier, final restore hid.
        const turns = this.#turns.listTurns(sessionId).filter((turn) => turn.ordinal >= target.ordinal && (turn.revertedBy === null || turn.revertedBy === pending?.id));
        const patches = turns.flatMap((turn) => {
          const checkpoint = this.#turns.getCheckpoint(turn.id);
          return checkpoint ? [{ checkpoint, files: this.#files(turn.id) }] : [];
        });
        const snapshot = this.#snapshot;
        if (patches.length > 0 && !snapshot) return err({ kind: "unavailable", message: `Checkpoints aren't available, so files can't be restored: ${this.#unavailable}` });
        this.#reverting.add(sessionId);
        try {
          let files = [...(pending?.files ?? [])];
          let safetyTree = pending?.safetyTree ?? "";
          if (snapshot && patches.length > 0) {
            // Files a checkpoint can't hold (ignored, too large) are left alone: restoring them would delete them.
            const restorable: { hash: string; files: string[] }[] = [];
            for (const patch of patches) {
              const excluded = await snapshot.excluded(patch.checkpoint.tree, patch.files);
              restorable.push({ hash: patch.checkpoint.tree, files: patch.files.filter((rel) => !excluded.has(rel)) });
            }
            if (!pending) safetyTree = await snapshot.track();
            const touched = [...new Set(restorable.flatMap((patch) => patch.files))];
            const result = await snapshot.revert(restorable.map((patch) => ({ hash: patch.hash, files: patch.files.map((rel) => path.join(snapshot.worktree, rel)) })));
            if (result.failed.length > 0) {
              await snapshot.revert([{ hash: safetyTree, files: touched.map((rel) => path.join(snapshot.worktree, rel)) }]);
              return err({ kind: "unavailable", message: `Some files couldn't be restored, so nothing was changed: ${result.failed.join(", ")}` });
            }
            files = [...new Set([...files, ...touched])];
          } else if (!pending && snapshot) {
            safetyTree = await snapshot.track();
          }
          const record = { id: pending?.id ?? `rev_${randomBytes(12).toString("hex")}`, sessionId, turnId: target.id, safetyTree, files, createdAt: this.#now() };
          this.#turns.transaction(() => {
            this.#turns.putRevert(record);
            this.#turns.markReverted(
              turns.map((turn) => turn.id),
              record.id,
            );
          });
        } finally {
          this.#reverting.delete(sessionId);
        }
        return this.#afterRewind(sessionId);
      }),
    );
  }

  /** Undo the session's last "Restore to here": its files as they were before it, and its turns shown again. */
  unrevert(sessionId: SessionId): Promise<Result<Session, EngineError>> {
    return this.#serial(sessionId, () =>
      this.#guarded(async () => {
        if (!this.#sessions.get(sessionId)) return err({ kind: "not_found", message: `No session ${sessionId}` });
        const pending = this.#turns.getRevert(sessionId);
        if (!pending) return conflict("There's no restore to undo. A restore is final once the next message is sent.");
        const holder = this.#host?.holdingTurn(sessionId) ?? null;
        if (holder) return conflict("A turn is running in this session. Wait for it to finish, or stop it, first.");
        const snapshot = this.#snapshot;
        if (pending.files.length > 0 && !snapshot) return err({ kind: "unavailable", message: `Checkpoints aren't available, so files can't be restored: ${this.#unavailable}` });
        this.#reverting.add(sessionId);
        try {
          if (snapshot && pending.files.length > 0 && pending.safetyTree) {
            const result = await snapshot.revert([{ hash: pending.safetyTree, files: pending.files.map((rel) => path.join(snapshot.worktree, rel)) }]);
            if (result.failed.length > 0) return err({ kind: "unavailable", message: `Some files couldn't be brought back: ${result.failed.join(", ")}` });
          }
          this.#turns.undoRevert(pending);
        } finally {
          this.#reverting.delete(sessionId);
        }
        return this.#afterRewind(sessionId);
      }),
    );
  }

  #afterRewind(sessionId: SessionId): Result<Session, EngineError> {
    const session = this.#sessions.get(sessionId);
    if (!session) return err({ kind: "not_found", message: `No session ${sessionId}` });
    this.#events.emit({ type: "session.reverted", data: { sessionId, revert: session.revert } });
    this.#events.emit({ type: "session.updated", data: { sessionId } });
    this.#events.emit({ type: "mermaide.review", data: { sessionId, turnId: null } });
    return ok(session);
  }

  #session(sessionId: SessionId): Result<Session, EngineError> {
    const session = this.#sessions.get(sessionId);
    return session ? ok(session) : err({ kind: "not_found", message: `No session ${sessionId}` });
  }

  /** Prune checkpoint objects past their age (design: 7 days). */
  cleanup(): Promise<void> {
    return this.#snapshot?.cleanup() ?? Promise.resolve();
  }
}

async function readSide(file: string): Promise<Side | "directory"> {
  const info = await lstat(file).catch(() => undefined);
  if (!info) return { data: null, link: false };
  if (info.isDirectory()) return "directory";
  if (info.isSymbolicLink()) return { data: Buffer.from(await readlink(file), "utf8"), link: true };
  return { data: await readFile(file), link: false };
}

function readSideSync(file: string): Side | "directory" {
  let info;
  try {
    info = lstatSync(file);
  } catch {
    return { data: null, link: false };
  }
  if (info.isDirectory()) return "directory";
  if (info.isSymbolicLink()) return { data: Buffer.from(readlinkSync(file), "utf8"), link: true };
  return { data: readFileSync(file), link: false };
}

/** Include file kind and absence so symlink or deletion changes cannot masquerade as equal bytes. */
function fingerprint(side: Side): string {
  return side.data === null ? "missing" : `${side.link ? "link" : "file"}:${createHash("sha256").update(side.data).digest("hex")}`;
}
