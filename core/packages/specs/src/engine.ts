// The spec engine (design: "Spec engine", R3.1–R3.3, R3.7): the phase machine (`phases.ts`) run
// against real spec folders and sessions.
//
// - Starting a document's phase runs its workflow agent (5.2) in a session of the workflow's
//   type, allowed to write exactly that document (a session write allowance, so the draft doesn't
//   ask), with a first message naming the spec folder. The session is kept in spec.json
//   (`sessions`), so "continue" and requested changes reach the session that wrote the draft.
// - When the phase's turn ends with the document on disk, the draft is up for review. The Plan
//   agent is read-only: its reply is saved as plan.md.
// - Approving records the document's SHA-256 and time (and keeps its text by hash in the data
//   folder, for the staleness diff), then moves to the next phase.
// - Staleness: `checkAll` (run by the Core on every config-watcher compile, and on each status
//   read) re-hashes approved documents. One that no longer matches makes the spec `stale`, and
//   the analysis maps the change to the design sections and tasks that need an update: by
//   requirement id first, then refined by the `cheap` role through `analyze`.
// - A spec folder without spec.json (a Kiro spec read in place) gets its state inferred in
//   memory; spec.json is written into the folder only when the user starts a phase or approves.
// - "Approve and execute" (Plan, R3.8): approves plan.md if it's up for review, then starts a new
//   session running the `build` agent on a turn with the approved plan.md attached; spec.json
//   `execution` records that turn and the SHA-256 it carried, and the spec is done when it
//   completes. A plan edited after its approval is stale and runs only once it's approved again.
// - Bug Fix (R3.8, `bugfix.ts`): bugfix.md is approved only once it has a Root Cause and a
//   reproduction command whose run on the unfixed code failed, with its pinned files unchanged
//   (`reproductionProblem`); the spec is done when `BugfixRunner` has verified the fix
//   (`bugfixFixed`), and reproducing it again after approval reopens bugfix.md (`reopenBugfix`).
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { BaseStore, writeAtomic } from "@mermaide/config";
import { canonicalPath, relativeInside } from "@mermaide/policy";
import {
  MAX_REFERENCE_CHARS,
  SessionId as SessionIdSchema,
  TurnId as TurnIdSchema,
  SpecAnalysis as SpecAnalysisSchema,
  SpecIdSchema,
  type CreateSessionRequest,
  type ReasoningEffort,
  type CreateTurnRequest,
  type EventEnvelope,
  type ReferencePart,
  type Result,
  type Session,
  type SessionId,
  type SpecActionResult,
  type SpecAnalysis,
  type SpecEvent,
  type SpecExecution,
  type SpecPhaseView,
  type SpecStatus,
  type StartSpecPhaseRequest,
  type StoredMessage,
  type Turn,
  type TurnId,
} from "@mermaide/protocol";
import { reproductionProblem } from "./bugfix.ts";
import { analysisPrompt, parseAnalysisReply, referenceImpact, refineImpact, SPEC_ANALYSIS_SYSTEM_PROMPT, withoutTaskStatuses, type Impact } from "./impact.ts";
import { inferredSpecState, initialSpecState, phaseAgent, transition, WORKFLOW_DOCUMENTS, workflowSessionType } from "./phases.ts";
import { documentHash, readSpecState, writeSpecState, type Approval, type PlanExecution, type SpecDocument, type SpecState, type SpecWorkflow } from "./spec-state.ts";
import { allTasks, parseTasks, serializeTasks, type TasksDocument } from "./tasks.ts";
import { readTasksFile } from "./tasks-file.ts";

export const SPEC_ROOTS = [".mermaide/specs", ".kiro/specs"] as const;
export type SpecRootName = (typeof SPEC_ROOTS)[number];
export interface SpecRef {
  readonly root: SpecRootName;
  readonly id: string;
}
/** A spec by folder name; without a root, `.mermaide/specs` first, then `.kiro/specs`. */
export interface SpecTarget {
  readonly root?: SpecRootName | undefined;
  readonly id: string;
}

/** The engine's errors, with the kinds the server maps to HTTP statuses. */
export type SpecError = { readonly kind: "invalid_input" | "not_found" | "conflict" | "busy" | "unavailable" | "storage" | "locked"; readonly message: string };
type HostError = SpecError;

/** What the spec engine needs from the agent engine (`Engine` has this shape). */
export interface SpecSessionHost {
  createSession(input: CreateSessionRequest): Result<Session, HostError>;
  getSession(id: SessionId): Result<Session, HostError>;
  listMessages(id: SessionId): Result<StoredMessage[], HostError>;
  readonly allowances: { grant(input: { readonly sessionId: SessionId; readonly agent: string; readonly files: readonly string[] }): void };
  readonly turns: { submit(sessionId: SessionId, input: CreateTurnRequest): Result<Turn, HostError> };
  readonly events: { subscribe(listener: (event: EventEnvelope) => void): () => void; emit(event: { readonly type: "mermaide.spec"; readonly data: SpecEvent }): unknown };
}

export type SpecAnalysisReply = { readonly kind: "replied"; readonly text: string } | { readonly kind: "unavailable"; readonly reason: string } | { readonly kind: "failed"; readonly message: string };
/** One `cheap`-role call for the staleness analysis (the Core picks the chain: `specAnalysisChain`). */
export type SpecAnalysisPort = (input: { readonly spec: string; readonly sessionModel: string | null; readonly system: string; readonly prompt: string; readonly signal: AbortSignal }) => Promise<SpecAnalysisReply>;

export interface SpecEngineOptions {
  readonly workspace: string;
  readonly host: SpecSessionHost;
  /** Where approved texts (by hash) and finished analyses are kept: `<dataDir>/specs/<workspace hash>`. Without it, only this run remembers them. */
  readonly dataDir?: string;
  readonly analyze?: SpecAnalysisPort;
  readonly analysisTimeoutMs?: number;
  readonly clock?: () => number;
  readonly log?: (message: string, data: Readonly<Record<string, unknown>>) => void;
}

/** Where a spec is, and its state (from spec.json, or inferred for a folder without one). */
export interface SpecLocation {
  readonly ref: SpecRef;
  readonly key: string;
  readonly dir: string;
  /** Workspace-relative folder with `/` and a trailing slash, as the agents see it. */
  readonly rel: string;
  readonly state: SpecState;
  readonly source: "file" | "inferred";
  readonly readOnly: boolean;
}
type Loaded = SpecLocation;

interface Drafting {
  readonly ref: SpecRef;
  readonly key: string;
  readonly dir: string;
  readonly document: SpecDocument;
  readonly sessionId: SessionId;
  readonly turnId: TurnId;
}

/** A plan's build turn, while it runs. */
interface Execution {
  readonly ref: SpecRef;
  readonly key: string;
  readonly dir: string;
  readonly sessionId: SessionId;
  readonly turnId: TurnId;
}

/** The agent "Approve and execute" runs the plan with (design: "starts a `build` turn with the plan attached"). */
export const EXECUTE_AGENT = "build";

const ENDED = new Set(["completed", "failed", "interrupted"]);
const DOCUMENT_ERRORS = new Set<SpecError["kind"]>(["invalid_input", "not_found", "conflict", "busy", "unavailable", "storage", "locked"]);
const conflict = (message: string): Result<never, SpecError> => ({ ok: false, error: { kind: "conflict", message } });
const fileOf = (document: SpecDocument) => `${document}.md`;
const list = (items: readonly string[]) => (items.length <= 1 ? (items[0] ?? "") : `${items.slice(0, -1).join(", ")} and ${items.at(-1) ?? ""}`);
const PHASE_REQUEST_HEADING = "The request:";
const PHASE_REVIEW_INSTRUCTION = "When it's ready, stop: the user reviews it, then approves it or asks for changes.";

export class SpecEngine {
  readonly workspace: string;
  readonly #host: SpecSessionHost;
  readonly #options: SpecEngineOptions;
  readonly #clock: () => number;
  readonly #store: BaseStore;
  readonly #taskApprovals = new Map<string, Buffer>();
  readonly #drafting = new Map<string, Drafting>();
  readonly #turns = new Map<string, Drafting>();
  readonly #executing = new Map<string, Execution>();
  readonly #executions = new Map<string, Execution>();
  readonly #errors = new Map<string, string>();
  readonly #analyses = new Map<string, { readonly fingerprint: string; analysis: SpecAnalysis }>();
  readonly #pending = new Set<Promise<void>>();
  readonly #unsubscribe: () => void;
  readonly #abort = new AbortController();

  constructor(options: SpecEngineOptions) {
    this.workspace = canonicalPath(options.workspace);
    this.#host = options.host;
    this.#options = options;
    this.#clock = options.clock ?? Date.now;
    this.#store = new BaseStore(options.dataDir ? path.join(options.dataDir, "approved") : undefined);
    this.#unsubscribe = options.host.events.subscribe((event) => this.#onEvent(event));
  }

  close(): void {
    this.#unsubscribe();
    this.#abort.abort();
  }

  /** Resolves when every analysis started so far has finished. */
  get busy(): boolean { return this.#pending.size > 0 || this.#drafting.size > 0 || this.#executing.size > 0; }

  async idle(): Promise<void> {
    while (this.#pending.size > 0) await Promise.all([...this.#pending]);
  }

  /** A spec's status now. Re-hashes its approved documents first, so the answer is never behind the watcher. */
  status(target: SpecTarget): Result<SpecStatus, SpecError> {
    const loaded = this.#load(target);
    if (!loaded.ok) return loaded;
    const refreshed = this.#refresh(loaded.value);
    return refreshed.ok ? { ok: true, value: this.#view(refreshed.value) } : refreshed;
  }

  /** Preserve exact imported approval before the runner edits only managed task markers. */
  preserveTaskApproval(target: SpecTarget, content: string): Result<void, SpecError> {
    const loaded = this.#load(target); if (!loaded.ok) return loaded;
    const approval = loaded.value.state.approvals.tasks;
    if (!approval || this.#store.get(approval.sha256) || this.#taskApprovals.has(approval.sha256)) return { ok: true, value: undefined };
    if (documentHash(content) !== approval.sha256) return conflict("The original approved task text is unavailable; review tasks.md before execution.");
    try {
      const bytes = Buffer.from(content); this.#store.put(bytes); this.#taskApprovals.set(approval.sha256, bytes);
      while (this.#taskApprovals.size > 128) this.#taskApprovals.delete(this.#taskApprovals.keys().next().value!);
      return { ok: true, value: undefined };
    }
    catch { return { ok: false, error: { kind: "storage", message: "The approved task text could not be preserved before execution." } }; }
  }

  approvedTaskText(sha256: string): string | undefined {
    return (this.#store.get(sha256) ?? this.#taskApprovals.get(sha256))?.toString("utf8");
  }

  /** Where a spec is and its state as spec.json says it (or as inferred), without re-hashing (the task runner's lookup). */
  locate(target: SpecTarget): Result<SpecLocation, SpecError> {
    const loaded = this.#load(target);
    return loaded.ok ? this.#refresh(loaded.value) : loaded;
  }

  /**
   * Change tasks.md on the user's say (task 5.5: accepted property-test offers, R3.6). `revise`
   * gets tasks.md and requirements.md as they are and returns the new tasks.md. When tasks.md's
   * approval was current, the new text is approved in its place, since the user's acceptance is the
   * review, and the spec doesn't go stale over it. A changed-since-approval tasks.md keeps its
   * old approval (it stays stale until someone reviews it).
   */
  reviseTasks<T>(target: SpecTarget, revise: (input: { readonly tasks: TasksDocument; readonly requirements: string | null }) => Result<{ readonly text: string; readonly value: T }, SpecError>): Result<T, SpecError> {
    const loaded = this.#writable(target);
    if (!loaded.ok) return loaded;
    const spec = loaded.value;
    if (!WORKFLOW_DOCUMENTS[spec.state.workflow].includes("tasks")) return conflict(`${spec.rel} is a ${spec.state.workflow} spec, which has no tasks.md.`);
    const busy = this.#busy(spec);
    if (busy) return busy;
    const file = path.join(spec.dir, "tasks.md");
    const read = readTasksFile(file);
    if (!read.ok) return read.reason === "missing" ? conflict(`${spec.rel}tasks.md doesn't exist yet: draft it first.`) : { ok: false, error: { kind: "storage", message: read.message } };
    const approval = spec.state.approvals.tasks;
    const approvedNow = approval !== null && approval !== undefined && !this.#changed(spec).includes("tasks");
    const revised = revise({ tasks: read.document, requirements: this.#text(spec, "requirements") });
    if (!revised.ok) return revised;
    const { text, value } = revised.value;
    if (text === serializeTasks(read.document)) return { ok: true, value };
    const bytes = Buffer.from(text, "utf8");
    try {
      writeAtomic(file, bytes);
    } catch (error) {
      return { ok: false, error: { kind: "storage", message: `${spec.rel}tasks.md can't be written: ${error instanceof Error ? error.message : String(error)}` } };
    }
    if (approvedNow && spec.source === "file") {
      this.#store.put(bytes);
      const saved = this.#save(spec, { ...spec.state, approvals: { ...spec.state.approvals, tasks: { sha256: documentHash(bytes), at: this.#now() } } });
      if (!saved.ok) return saved;
    }
    return { ok: true, value };
  }

  /** Re-hash every spec's approved documents (the Core calls this when a watched config folder changed). */
  checkAll(): void {
    for (const root of SPEC_ROOTS) {
      const folder = path.join(this.workspace, root);
      let names: string[];
      try {
        names = readdirSync(folder, { withFileTypes: true }).filter((entry) => entry.isDirectory() && SpecIdSchema.safeParse(entry.name).success).map((entry) => entry.name);
      } catch {
        continue;
      }
      for (const id of names) {
        if (!existsSync(path.join(folder, id, "spec.json"))) continue;
        const loaded = this.#load({ root, id });
        if (loaded.ok) {
          const refreshed = this.#refresh(loaded.value);
          if (!refreshed.ok) this.#options.log?.("a spec's staleness couldn't be saved", { spec: `${root}/${id}`, error: refreshed.error.message });
        }
      }
    }
  }

  /** Create `.mermaide/specs/<name>` with its workflow's spec.json; with a prompt, start its first phase. */
  create(input: { readonly name: string; readonly workflow: SpecWorkflow; readonly prompt?: string | undefined; readonly model?: string | null | undefined; readonly effort?: ReasoningEffort | null | undefined }): Result<SpecActionResult, SpecError> {
    if (!SpecIdSchema.safeParse(input.name).success) return { ok: false, error: { kind: "invalid_input", message: `name: ${input.name} isn't a spec folder name (lower-case letters, digits, ., _, -)` } };
    const ref: SpecRef = { root: ".mermaide/specs", id: input.name };
    const dir = path.join(this.workspace, ref.root, ref.id);
    if (!this.#inside(dir)) return { ok: false, error: { kind: "invalid_input", message: `${ref.root} leads out of the workspace` } };
    if (existsSync(dir) && readdirSync(dir).length > 0) return conflict(`A spec named ${input.name} already exists in ${ref.root}.`);
    const written = writeSpecState({ file: path.join(dir, "spec.json"), state: initialSpecState(input.workflow) });
    if (!written.ok) return { ok: false, error: { kind: "storage", message: written.message } };
    const first = WORKFLOW_DOCUMENTS[input.workflow][0];
    this.#emit(ref, { phase: first, document: null, reason: "created" });
    if (input.prompt !== undefined) return this.start(ref, first, { prompt: input.prompt, model: input.model, effort: input.effort });
    const status = this.status(ref);
    return status.ok ? { ok: true, value: { spec: status.value, session: null, turn: null } } : status;
  }

  /** Start or continue a document's phase (see the file comment). */
  start(target: SpecTarget, document: SpecDocument, request: StartSpecPhaseRequest = {}): Result<SpecActionResult, SpecError> {
    const loaded = this.#writable(target);
    if (!loaded.ok) return loaded;
    const spec = loaded.value;
    const busy = this.#busy(spec);
    if (busy) return busy;
    const changed = this.#changed(spec);
    let prompt = request.prompt;
    let previous: Session | undefined;
    if (request.afterApproval !== undefined) {
      // A delayed click must never accept edits via the stale-document regeneration path.
      const order = WORKFLOW_DOCUMENTS[spec.state.workflow];
      const prior = order[order.indexOf(document) - 1];
      if (!prior || spec.state.phase !== document || changed.length || spec.state.approvals[prior]?.sha256 !== request.afterApproval) {
        return conflict("The spec or its approvals changed. Review the current documents before drafting.");
      }
      if (existsSync(path.join(spec.dir, fileOf(document)))) return conflict(`${fileOf(document)} already exists. Review it before making changes.`);
      previous = this.#reusable(spec, prior);
      prompt ??= this.#initialDraftRequest(spec);
    }
    const now = this.#now();
    const current: Partial<Record<SpecDocument, Approval>> = {};
    for (const name of changed) {
      const bytes = this.#bytes(spec, name);
      if (bytes) current[name] = { sha256: this.#store.put(bytes), at: now };
    }
    const next = transition(spec.state, { kind: "start", document, changed, current });
    if (!next.ok) return conflict(next.message);
    // Regenerating from a change: the phase's first message carries what the analysis found.
    const regenerate = spec.state.phase === "stale" ? { changed, analysis: this.#analyses.get(spec.key)?.analysis ?? this.#referenceAnalysis(spec, changed) } : undefined;
    // A new session for a regeneration: the old draft's conversation predates the change.
    const reuse = regenerate === undefined ? this.#reusable(spec, document) : undefined;
    const message = reuse && this.#bytes(spec, document) ? (prompt ?? `Continue the draft of \`${fileOf(document)}\` in \`${spec.rel}\`, then stop for review.`) : phaseMessage({ spec, document, prompt, regenerate });
    const model = request.model === undefined ? previous?.model : request.model;
    const effort = request.effort === undefined ? previous?.effort : request.effort;
    return this.#launch({ ...spec, state: next.state }, document, message, model, reuse, "started", effort);
  }

  /** Approve a document as it is now: record its SHA-256 and time and move on (R3.1–R3.3). */
  approve(target: SpecTarget, document: SpecDocument, request: { readonly sha256?: string | undefined } = {}): Result<SpecActionResult, SpecError> {
    const loaded = this.#writable(target);
    if (!loaded.ok) return loaded;
    const spec = loaded.value;
    const drafting = this.#drafting.get(spec.key);
    if (drafting?.document === document) return conflict(`${fileOf(document)} is still being drafted in session ${drafting.sessionId}: wait for its turn to end.`);
    const bytes = this.#bytes(spec, document);
    const at = this.#now();
    const current: Partial<Record<SpecDocument, Approval>> = {};
    for (const other of WORKFLOW_DOCUMENTS[spec.state.workflow]) {
      const text = other === document ? undefined : this.#bytes(spec, other);
      if (text) current[other] = { sha256: documentHash(text), at };
    }
    const sha256 = bytes ? documentHash(bytes) : "0".repeat(64);
    // The phase decides first, so an approval out of turn says so even before the document exists.
    const next = transition(spec.state, { kind: "approve", document, approval: { sha256, at }, changed: this.#changed(spec), current });
    if (!next.ok) return conflict(next.message);
    if (!bytes) return conflict(`${fileOf(document)} doesn't exist yet: start its phase to draft it.`);
    if (request.sha256 !== undefined && request.sha256 !== sha256) return conflict(`${fileOf(document)} changed since it was reviewed: review it again, then approve.`);
    // A Bug Fix's root cause is approved with a reproduction that fails on the unfixed code (R3.8).
    if (document === "bugfix") {
      const problem = reproductionProblem({ workspace: this.workspace, text: bytes.toString("utf8"), recorded: spec.state.bugfix?.reproduction });
      if (problem) return conflict(problem);
    }
    // The approved texts are kept by hash, for the diff when one changes.
    this.#store.put(bytes);
    for (const other of WORKFLOW_DOCUMENTS[spec.state.workflow]) {
      const text = current[other] ? this.#bytes(spec, other) : undefined;
      if (text) this.#store.put(text);
    }
    const saved = this.#save(spec, next.state);
    if (!saved.ok) return saved;
    this.#errors.delete(`${spec.key}#${document}`);
    this.#emit(spec.ref, { phase: next.state.phase, document, reason: "approved" });
    const status = this.status(spec.ref);
    return status.ok ? { ok: true, value: { spec: status.value, session: null, turn: null } } : status;
  }

  /** Send feedback on a draft to its phase session as the next turn. */
  requestChanges(target: SpecTarget, document: SpecDocument, request: { readonly feedback: string }): Result<SpecActionResult, SpecError> {
    const loaded = this.#writable(target);
    if (!loaded.ok) return loaded;
    const spec = loaded.value;
    const next = transition(spec.state, { kind: "request_changes", document });
    if (!next.ok) return conflict(next.message);
    const busy = this.#busy(spec);
    if (busy) return busy;
    if (!this.#bytes(spec, document)) return conflict(`There's no draft of ${fileOf(document)} to change yet: start its phase to draft it.`);
    const reuse = this.#reusable(spec, document);
    const message = feedbackMessage({ spec, document, feedback: request.feedback, withContext: reuse === undefined });
    return this.#launch(spec, document, message, undefined, reuse, "changes_requested");
  }

  /**
   * "Approve and execute" a Plan spec (design: "Plan workflow (R3.8)"). In the plan phase,
   * plan.md is approved as it is now, like `approve`; once approved, the approved plan runs again.
   * Either way the approval must match plan.md now: an edited plan is stale and needs approving
   * again. Then a new session runs the `build` agent on a turn with the approved text attached as
   * a `#Spec` reference, and the spec is done when that turn completes.
   */
  execute(target: SpecTarget, request: { readonly sha256?: string | undefined; readonly model?: string | null | undefined; readonly mode?: "autopilot" | "supervised" | undefined } = {}): Result<SpecActionResult, SpecError> {
    const loaded = this.#writable(target);
    if (!loaded.ok) return loaded;
    const spec = loaded.value;
    if (spec.state.workflow !== "plan") return conflict(`${spec.rel} is a ${spec.state.workflow} spec: only a Plan spec is executed with a build turn${WORKFLOW_DOCUMENTS[spec.state.workflow].includes("tasks") ? "; run its tasks instead" : ""}.`);
    const busy = this.#busy(spec);
    if (busy) return busy;
    const bytes = this.#bytes(spec, "plan");
    const at = this.#now();
    const sha256 = bytes ? documentHash(bytes) : "0".repeat(64);
    const next = transition(spec.state, { kind: "execute", document: "plan", approval: { sha256, at }, changed: this.#changed(spec) });
    if (!next.ok) return conflict(next.message);
    if (!bytes) return conflict("plan.md doesn't exist yet: start the plan phase to draft it.");
    if (request.sha256 !== undefined && request.sha256 !== sha256) return conflict("plan.md changed since it was reviewed: review it again, then approve and execute.");
    const approvedNow = spec.state.phase === "plan";
    // The approval (and the approved text, kept by hash for the diff when it changes) is saved first.
    this.#store.put(bytes);
    const approved = this.#save(spec, next.state);
    if (!approved.ok) return approved;
    const text = bytes.toString("utf8");
    const file = `${spec.rel}plan.md`;
    const created = this.#host.createSession({ title: `${spec.ref.id}: execute plan.md`, type: "vibe", agent: EXECUTE_AGENT, ...(request.mode === undefined ? {} : { mode: request.mode }), ...(request.model === undefined ? {} : { model: request.model }) });
    if (!created.ok) return { ok: false, error: fromHost(created.error) };
    const session = created.value;
    const truncated = text.length > MAX_REFERENCE_CHARS;
    const reference: ReferencePart = { type: "reference", kind: "spec", label: `#Spec ${spec.ref.id} plan.md`, source: file, text: truncated ? text.slice(0, MAX_REFERENCE_CHARS) : text, ...(truncated ? { truncated: true } : {}) };
    const turn = this.#host.turns.submit(session.id, { prompt: executeMessage({ file, sha256, truncated }), agent: EXECUTE_AGENT, references: [reference] });
    if (!turn.ok) return { ok: false, error: fromHost(turn.error) };
    const execution: PlanExecution = { sessionId: session.id, turnId: turn.value.id, sha256, at, outcome: "running" };
    const saved = this.#save(spec, { ...next.state, execution });
    // The turn runs either way; the status then shows the earlier execution until this one ends.
    if (!saved.ok) this.#options.log?.("a plan's execution couldn't be recorded in spec.json", { spec: spec.key, error: saved.error.message });
    const running: Execution = { ref: spec.ref, key: spec.key, dir: spec.dir, sessionId: session.id, turnId: turn.value.id };
    this.#executing.set(spec.key, running);
    this.#executions.set(turn.value.id, running);
    if (approvedNow) this.#emit(spec.ref, { phase: "executing", document: "plan", reason: "approved" });
    this.#emit(spec.ref, { phase: "executing", document: "plan", reason: "executing" });
    const status = this.status(spec.ref);
    return status.ok ? { ok: true, value: { spec: status.value, session, turn: turn.value } } : status;
  }

  /**
   * A Bug Fix spec's fix is verified (`BugfixRunner`: the reproduction passes and the suite still
   * passes): executing → done. bugfix.md must still match its approval.
   */
  bugfixFixed(target: SpecTarget): Result<SpecStatus, SpecError> {
    const loaded = this.#writable(target);
    if (!loaded.ok) return loaded;
    const spec = loaded.value;
    if (spec.state.workflow !== "bugfix") return conflict(`${spec.rel} is a ${spec.state.workflow} spec, not a Bug Fix spec.`);
    if (this.#changed(spec).length > 0) return conflict("bugfix.md changed since it was approved: the fix can't be marked done against it.");
    const next = transition(spec.state, { kind: "executed", completed: true });
    if (!next.ok) return conflict(next.message);
    if (next.state.phase !== spec.state.phase) {
      const saved = this.#save(spec, next.state);
      if (!saved.ok) return saved;
      this.#emit(spec.ref, { phase: next.state.phase, document: null, reason: "done" });
    }
    return this.status(spec.ref);
  }

  /**
   * A Bug Fix spec's reproduction is about to be recorded again after bugfix.md's approval
   * (`BugfixRunner`, when the user reproduces an executing or stale spec): back to the bugfix
   * phase with bugfix.md unapproved, so the new reproduction and its pins are approved first.
   */
  reopenBugfix(target: SpecTarget): Result<SpecStatus, SpecError> {
    const loaded = this.#writable(target);
    if (!loaded.ok) return loaded;
    const spec = loaded.value;
    if (spec.state.workflow !== "bugfix") return conflict(`${spec.rel} is a ${spec.state.workflow} spec, not a Bug Fix spec.`);
    const next = transition(spec.state, { kind: "reopen", document: "bugfix" });
    if (!next.ok) return conflict(next.message);
    if (next.state.phase !== spec.state.phase) {
      const saved = this.#save(spec, next.state);
      if (!saved.ok) return saved;
      this.#emit(spec.ref, { phase: next.state.phase, document: "bugfix", reason: "started" });
    }
    return this.status(spec.ref);
  }

  // ── Internals ────────────────────────────────────────────────────────────────

  #now(): string {
    return new Date(this.#clock()).toISOString();
  }

  /** Whether a path, as far as it exists, resolves inside the workspace (not the workspace itself). */
  #inside(target: string): boolean {
    const relative = relativeInside(this.workspace, target);
    return relative !== undefined && relative !== "";
  }

  #load(target: SpecTarget): Result<Loaded, SpecError> {
    const notFound: Result<never, SpecError> = { ok: false, error: { kind: "not_found", message: `No spec ${target.id}${target.root ? ` in ${target.root}` : ""}` } };
    if (!SpecIdSchema.safeParse(target.id).success) return notFound;
    const root = target.root ?? SPEC_ROOTS.find((candidate) => existsSync(path.join(this.workspace, candidate, target.id))) ?? SPEC_ROOTS[0];
    const ref: SpecRef = { root, id: target.id };
    const dir = path.join(this.workspace, ref.root, ref.id);
    try {
      if (!statSync(dir).isDirectory() || !this.#inside(dir)) return notFound;
    } catch {
      return notFound;
    }
    const key = `${ref.root}/${ref.id}`;
    const rel = `${key}/`;
    const file = path.join(dir, "spec.json");
    if (existsSync(file)) {
      const read = readSpecState(file);
      if (!read.ok) return conflict(`${rel}spec.json can't be used until it's fixed: ${read.message}`);
      return { ok: true, value: { ref, key, dir, rel, state: read.state, source: "file", readOnly: read.readOnly } };
    }
    const present = new Set(WORKFLOW_ORDER.filter((document) => existsSync(path.join(dir, fileOf(document)))));
    const workflow = inferWorkflow(dir, present);
    return { ok: true, value: { ref, key, dir, rel, state: inferredSpecState(workflow, present), source: "inferred", readOnly: false } };
  }

  #writable(target: SpecTarget): Result<Loaded, SpecError> {
    const loaded = this.#load(target);
    if (loaded.ok && loaded.value.readOnly) return conflict(`${loaded.value.rel}spec.json is from a newer version of Mermaide and is read-only until Mermaide is updated.`);
    return loaded;
  }

  #busy(spec: Loaded): Result<never, SpecError> | undefined {
    const drafting = this.#drafting.get(spec.key);
    if (drafting) return conflict(`${fileOf(drafting.document)} is being drafted in session ${drafting.sessionId}: wait for its turn to end, or stop it.`);
    const executing = this.#executing.get(spec.key);
    return executing ? conflict(`The plan is being executed in session ${executing.sessionId}: wait for its turn to end, or stop it.`) : undefined;
  }

  #bytes(spec: Pick<Loaded, "dir">, document: SpecDocument): Buffer | undefined {
    try {
      return readFileSync(path.join(spec.dir, fileOf(document)));
    } catch {
      return undefined;
    }
  }

  #text(spec: Pick<Loaded, "dir">, document: SpecDocument): string | null {
    return this.#bytes(spec, document)?.toString("utf8") ?? null;
  }

  #save(spec: Loaded, state: SpecState): Result<void, SpecError> {
    const written = writeSpecState({ file: path.join(spec.dir, "spec.json"), state });
    if (written.ok) return { ok: true, value: undefined };
    return { ok: false, error: { kind: written.reason === "newer" ? "conflict" : "storage", message: written.message } };
  }

  /** The approved documents that no longer match their approval. tasks.md changes only in its status markers don't count. */
  #changed(spec: Loaded): SpecDocument[] {
    return WORKFLOW_DOCUMENTS[spec.state.workflow].filter((document) => {
      const approval = spec.state.approvals[document];
      if (!approval) return false;
      const bytes = this.#bytes(spec, document);
      if (!bytes) return true;
      if (documentHash(bytes) === approval.sha256) return false;
      if (document !== "tasks") return true;
      const approved = this.approvedTaskText(approval.sha256);
      return approved === undefined || withoutTaskStatuses(approved) !== withoutTaskStatuses(bytes.toString("utf8"));
    });
  }

  #taskCounts(spec: Loaded): SpecStatus["tasks"] {
    const text = WORKFLOW_DOCUMENTS[spec.state.workflow].includes("tasks") ? this.#text(spec, "tasks") : null;
    if (text === null) return null;
    const tasks = allTasks(parseTasks(text));
    const required = tasks.filter((task) => !task.optional);
    return { total: tasks.length, completed: tasks.filter((task) => task.status === "completed").length, required: required.length, requiredCompleted: required.filter((task) => task.status === "completed").length };
  }

  /** Apply the watcher's findings (staleness, done) and keep the analysis current. */
  #refresh(spec: Loaded): Result<Loaded, SpecError> {
    const changed = this.#changed(spec);
    const tasks = this.#taskCounts(spec);
    const tasksDone = tasks !== null && tasks.required > 0 && tasks.requiredCompleted === tasks.required;
    const next = transition(spec.state, { kind: "check", changed, tasksDone });
    let current = spec;
    if (next.ok && JSON.stringify(next.state) !== JSON.stringify(spec.state) && spec.source === "file" && !spec.readOnly) {
      const saved = this.#save(spec, next.state);
      if (!saved.ok) return saved;
      current = { ...spec, state: next.state };
      const reason: SpecEvent["reason"] = next.state.phase === "stale" ? "stale" : spec.state.phase === "stale" ? "fresh" : next.state.phase === "done" ? "done" : "executing";
      this.#emit(spec.ref, { phase: next.state.phase, document: next.state.phase === "stale" ? (changed[0] ?? null) : null, reason });
    }
    if (current.state.phase === "stale") this.#analyse(current, changed);
    else this.#analyses.delete(current.key);
    return { ok: true, value: current };
  }

  /** A session spec.json names, if it still exists. */
  #session(id: string | undefined): Session | undefined {
    const parsed = SessionIdSchema.safeParse(id);
    if (!parsed.success) return undefined;
    const session = this.#host.getSession(parsed.data);
    return session.ok ? session.value : undefined;
  }

  /** The document's phase session, when it still exists and runs the phase's agent. */
  #reusable(spec: Loaded, document: SpecDocument): Session | undefined {
    const session = this.#session(spec.state.sessions?.[document]);
    return session?.agent === phaseAgent(spec.state.workflow, document) ? session : undefined;
  }

  /** Recover the original request from this spec's first draft turn. Imported drafts may have no session. */
  #initialDraftRequest(spec: Loaded): string | undefined {
    const document = WORKFLOW_DOCUMENTS[spec.state.workflow][0];
    const session = this.#reusable(spec, document);
    if (!session) return;
    const messages = this.#host.listMessages(session.id);
    if (!messages.ok) return;
    const first = messages.value.find(message => message.role === "user");
    const part = first?.parts[0];
    if (first?.ordinal !== 1 || first.parts.length !== 1 || part?.type !== "text" || part.steerId) return;
    // Match the generated framing for this spec. The user's text may itself contain either heading.
    const suffix = `\n\n${PHASE_REVIEW_INSTRUCTION}`;
    const prefix = phaseMessage({ spec, document }).slice(0, -suffix.length) + `\n\n${PHASE_REQUEST_HEADING}\n`;
    if (!part.text.startsWith(prefix) || !part.text.endsWith(suffix)) return;
    return part.text.slice(prefix.length, -suffix.length) || undefined;
  }

  /** Run the phase's agent: reuse its session or create one, allow it the document, persist, and submit the turn. */
  #launch(spec: Loaded, document: SpecDocument, prompt: string, model: string | null | undefined, reuse: Session | undefined, reason: "started" | "changes_requested", effort?: ReasoningEffort | null): Result<SpecActionResult, SpecError> {
    const agent = phaseAgent(spec.state.workflow, document);
    let session: Session;
    if (reuse !== undefined) {
      session = reuse;
    } else {
      const created = this.#host.createSession({ title: `${spec.ref.id}: ${fileOf(document)}`, type: workflowSessionType(spec.state.workflow), mode: "autopilot", agent, ...(model === undefined ? {} : { model }), ...(effort === undefined ? {} : { effort }) });
      if (!created.ok) return { ok: false, error: fromHost(created.error) };
      session = created.value;
    }
    // The Plan agent writes nothing: its reply becomes plan.md. The others may write their one document without asking.
    this.#host.allowances.grant({ sessionId: session.id, agent, files: document === "plan" ? [] : [path.join(spec.dir, fileOf(document))] });
    const state: SpecState = { ...spec.state, sessions: { ...spec.state.sessions, [document]: session.id } };
    const saved = this.#save(spec, state);
    if (!saved.ok) return saved;
    const turn = this.#host.turns.submit(session.id, { prompt, agent, ...(reuse !== undefined && model !== undefined ? { model } : {}), ...(effort === undefined ? {} : { effort }) });
    if (!turn.ok) return { ok: false, error: fromHost(turn.error) };
    const drafting: Drafting = { ref: spec.ref, key: spec.key, dir: spec.dir, document, sessionId: session.id, turnId: turn.value.id };
    this.#drafting.set(spec.key, drafting);
    this.#turns.set(turn.value.id, drafting);
    this.#errors.delete(`${spec.key}#${document}`);
    this.#emit(spec.ref, { phase: state.phase, document, reason });
    const status = this.status(spec.ref);
    return status.ok ? { ok: true, value: { spec: status.value, session, turn: turn.value } } : status;
  }

  #onEvent(event: EventEnvelope): void {
    if (event.type !== "turn.state" || typeof event.data !== "object" || event.data === null) return;
    const data: Record<string, unknown> = { ...event.data };
    if (typeof data.turnId !== "string" || typeof data.to !== "string" || !ENDED.has(data.to)) return;
    const execution = this.#executions.get(data.turnId);
    if (execution) return this.#executed(execution, data.to, typeof data.reason === "string" && data.reason ? data.reason : undefined);
    const drafting = this.#turns.get(data.turnId);
    if (!drafting) return;
    this.#turns.delete(data.turnId);
    if (this.#drafting.get(drafting.key)?.turnId === drafting.turnId) this.#drafting.delete(drafting.key);
    const errorKey = `${drafting.key}#${drafting.document}`;
    const fail = (message: string) => {
      this.#errors.set(errorKey, message);
      this.#emit(drafting.ref, { phase: drafting.document, document: drafting.document, reason: "draft_failed" });
    };
    if (data.to !== "completed") return fail(`The draft's turn ${data.to}${typeof data.reason === "string" && data.reason ? `: ${data.reason}` : "."}`);
    if (drafting.document === "plan") {
      const reply = this.#reply(drafting);
      if (!reply) return fail("The plan agent's reply was empty, so there's no plan.md to review.");
      try {
        writeAtomic(path.join(drafting.dir, "plan.md"), reply.endsWith("\n") ? reply : `${reply}\n`);
      } catch (error) {
        return fail(`plan.md couldn't be written: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    if (!existsSync(path.join(drafting.dir, fileOf(drafting.document)))) return fail(`The agent ended its turn without writing ${fileOf(drafting.document)}.`);
    this.#errors.delete(errorKey);
    this.#emit(drafting.ref, { phase: drafting.document, document: drafting.document, reason: "drafted" });
  }

  /** A plan's build turn ended: record the outcome, and a completed turn makes the spec done. */
  #executed(execution: Execution, to: string, reason: string | undefined): void {
    this.#executions.delete(execution.turnId);
    if (this.#executing.get(execution.key)?.turnId === execution.turnId) this.#executing.delete(execution.key);
    const loaded = this.#load(execution.ref);
    if (!loaded.ok || loaded.value.readOnly) return;
    const spec = loaded.value;
    const recorded = spec.state.execution;
    if (recorded?.turnId !== execution.turnId) return;
    const completed = to === "completed";
    const next = transition(spec.state, { kind: "executed", completed });
    const state = next.ok ? next.state : spec.state;
    const outcome: PlanExecution["outcome"] = completed ? "completed" : to === "failed" ? "failed" : "interrupted";
    const { reason: _previous, ...rest } = recorded;
    const saved = this.#save(spec, { ...state, execution: { ...rest, outcome, ...(reason && !completed ? { reason: reason.slice(0, 2000) } : {}) } });
    if (!saved.ok) this.#options.log?.("a plan's execution outcome couldn't be saved", { spec: spec.key, error: saved.error.message });
    this.#emit(spec.ref, completed ? { phase: state.phase, document: null, reason: "done" } : { phase: state.phase, document: "plan", reason: "execution_failed" });
  }

  /** The plan's execution as the status shows it: a run spec.json calls running that this Core isn't following was interrupted. */
  #execution(spec: Loaded): SpecExecution | null {
    const recorded = spec.state.execution;
    if (!recorded) return null;
    const sessionId = SessionIdSchema.safeParse(recorded.sessionId);
    const turnId = TurnIdSchema.safeParse(recorded.turnId);
    if (!sessionId.success || !turnId.success) return null;
    const lost = recorded.outcome === "running" && this.#executing.get(spec.key)?.turnId !== recorded.turnId;
    return { sessionId: sessionId.data, turnId: turnId.data, sha256: recorded.sha256, at: recorded.at, status: lost ? "interrupted" : recorded.outcome, reason: lost ? "The Core stopped following this run (it restarted while the turn ran)." : (recorded.reason ?? null) };
  }

  /** The text the turn's assistant messages ended with. */
  #reply(drafting: Drafting): string {
    const messages = this.#host.listMessages(drafting.sessionId);
    if (!messages.ok) return "";
    const texts = messages.value.filter((message) => message.turnId === drafting.turnId && message.role === "assistant").map((message) => message.parts.flatMap((part) => (part.type === "text" ? [part.text] : [])).join(""));
    return (texts.filter((text) => text.trim() !== "").at(-1) ?? "").trim();
  }

  #emit(ref: SpecRef, data: Omit<SpecEvent, "id" | "root">): void {
    this.#host.events.emit({ type: "mermaide.spec", data: { id: ref.id, root: ref.root, ...data } });
  }

  #analysisInput(spec: Loaded, changed: readonly SpecDocument[]) {
    const approved: Partial<Record<SpecDocument, string | null>> = {};
    const current: Partial<Record<SpecDocument, string | null>> = {};
    for (const document of WORKFLOW_DOCUMENTS[spec.state.workflow]) {
      current[document] = this.#text(spec, document);
      if (changed.includes(document)) approved[document] = this.#store.get(spec.state.approvals[document]?.sha256)?.toString("utf8") ?? null;
    }
    return { changed, approved, current };
  }

  #referenceAnalysis(spec: Loaded, changed: readonly SpecDocument[]): SpecAnalysis {
    return fromImpact(referenceImpact(this.#analysisInput(spec, changed)), { status: "running", reason: null, summary: null });
  }

  /** Start the analysis for the spec's current change, once per change. */
  #analyse(spec: Loaded, changed: readonly SpecDocument[]): void {
    const input = this.#analysisInput(spec, changed);
    const fingerprint = documentHash(JSON.stringify({ changed, approved: changed.map((document) => spec.state.approvals[document]?.sha256 ?? null), current: Object.entries(input.current).map(([document, text]) => [document, text === null ? null : documentHash(text)]) }));
    if (this.#analyses.get(spec.key)?.fingerprint === fingerprint) return;
    const cacheFile = this.#options.dataDir ? path.join(this.#options.dataDir, "analysis", `${fingerprint}.json`) : undefined;
    const cached = cacheFile ? readCached(cacheFile) : undefined;
    if (cached) {
      this.#analyses.set(spec.key, { fingerprint, analysis: cached });
      return;
    }
    const impact = referenceImpact(input);
    const entry = { fingerprint, analysis: fromImpact(impact, { status: "running", reason: null, summary: null }) };
    this.#analyses.set(spec.key, entry);
    const finish = (analysis: SpecAnalysis) => {
      if (this.#analyses.get(spec.key) !== entry) return;
      entry.analysis = analysis;
      if (cacheFile && analysis.status === "done") {
        try {
          writeAtomic(cacheFile, `${JSON.stringify(analysis)}\n`);
        } catch (error) {
          this.#options.log?.("a spec analysis couldn't be cached", { file: cacheFile, err: error });
        }
      }
      this.#emit(spec.ref, { phase: "stale", document: changed[0] ?? null, reason: "analyzed" });
    };
    const analyze = this.#options.analyze;
    if (!analyze) {
      finish(fromImpact(impact, { status: "reference_only", reason: "This Core has no model for spec analysis; the list comes from requirement ids alone.", summary: null }));
      return;
    }
    // A spec whose phase sessions are pinned to a model keeps the analysis on it when it's local (`specAnalysisChain`).
    const sessionModel = Object.values(spec.state.sessions ?? {}).flatMap((id) => this.#session(id)?.model ?? [])[0] ?? null;
    const signal = AbortSignal.any([this.#abort.signal, AbortSignal.timeout(this.#options.analysisTimeoutMs ?? 60_000)]);
    const run = (async () => {
      const reply = await analyze({ spec: spec.rel, sessionModel, system: SPEC_ANALYSIS_SYSTEM_PROMPT, prompt: analysisPrompt({ ...input, impact, spec: spec.rel }), signal }).catch((error: unknown): SpecAnalysisReply => ({ kind: "failed", message: error instanceof Error ? error.message : String(error) }));
      switch (reply.kind) {
        case "unavailable":
          return finish(fromImpact(impact, { status: "reference_only", reason: reply.reason, summary: null }));
        case "failed":
          return finish(fromImpact(impact, { status: "failed", reason: `The model didn't answer: ${reply.message}`, summary: null }));
        case "replied": {
          const parsed = parseAnalysisReply(reply.text);
          if (!parsed.ok) return finish(fromImpact(impact, { status: "failed", reason: `The model's reply wasn't usable: ${parsed.message}`, summary: null }));
          return finish(fromImpact(refineImpact({ impact, reply: parsed.reply, design: input.current.design ?? null, tasks: input.current.tasks ?? null }), { status: "done", reason: null, summary: parsed.reply.summary }));
        }
        default: {
          const exhaustive: never = reply;
          return exhaustive;
        }
      }
    })();
    const tracked = run.finally(() => this.#pending.delete(tracked));
    this.#pending.add(tracked);
  }

  #view(spec: Loaded): SpecStatus {
    const { state } = spec;
    const changed = this.#changed(spec);
    const drafting = this.#drafting.get(spec.key);
    const phases = WORKFLOW_DOCUMENTS[state.workflow].map((document): SpecPhaseView => {
      const bytes = this.#bytes(spec, document);
      const approval = state.approvals[document] ?? null;
      const isDrafting = drafting?.document === document;
      const status: SpecPhaseView["status"] = changed.includes(document) ? "stale" : approval ? "approved" : state.phase === document ? (isDrafting ? "drafting" : bytes ? "review" : "draft") : "pending";
      const sessionId = state.sessions?.[document];
      return {
        document,
        file: `${spec.rel}${fileOf(document)}`,
        agent: phaseAgent(state.workflow, document),
        status,
        sha256: bytes ? documentHash(bytes) : null,
        approval,
        sessionId: SessionIdSchema.safeParse(sessionId).data ?? null,
        turnId: isDrafting ? drafting.turnId : null,
        error: this.#errors.get(`${spec.key}#${document}`) ?? null,
      };
    });
    const stale = state.phase === "stale" ? { documents: changed, from: state.staleFrom ?? "executing", analysis: this.#analyses.get(spec.key)?.analysis ?? this.#referenceAnalysis(spec, changed) } : null;
    return { id: spec.ref.id, root: spec.ref.root, folder: spec.rel.slice(0, -1), workflow: state.workflow, phase: state.phase, state: spec.source, readOnly: spec.readOnly, phases, stale, tasks: this.#taskCounts(spec), execution: state.workflow === "plan" ? this.#execution(spec) : null };
  }
}

const WORKFLOW_ORDER = ["requirements", "bugfix", "plan", "design", "tasks"] as const satisfies readonly SpecDocument[];

/**
 * A folder without spec.json: Kiro's `.config.kiro` (`workflowType`, `specType`) when it has one,
 * else the documents there (bugfix.md alone is Bug Fix, plan.md alone Plan, tasks.md alone Quick
 * Spec), else requirements-first.
 */
export function inferWorkflow(dir: string, present: ReadonlySet<SpecDocument>): SpecWorkflow {
  let config: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(readFileSync(path.join(dir, ".config.kiro"), "utf8"));
    if (typeof parsed === "object" && parsed !== null) config = { ...parsed };
  } catch {
    // No Kiro config, or one that doesn't parse: the documents decide.
  }
  if (config.specType === "bugfix" || (present.has("bugfix") && !present.has("requirements"))) return "bugfix";
  if (config.workflowType === "design-first") return "design-first";
  if (config.workflowType === "requirements-first") return "requirements-first";
  if (present.size === 1 && present.has("plan")) return "plan";
  if (present.size === 1 && present.has("tasks")) return "quick";
  return "requirements-first";
}

function fromHost(error: HostError): SpecError {
  return DOCUMENT_ERRORS.has(error.kind) ? error : { kind: "unavailable", message: error.message };
}

function fromImpact(impact: Impact, meta: Pick<SpecAnalysis, "status" | "reason" | "summary">): SpecAnalysis {
  return {
    ...meta,
    changedRequirements: impact.changedRequirements.map((change) => ({ ...change })),
    designSections: impact.designSections.map((section) => ({ ...section, requirements: [...section.requirements], sources: [...section.sources] })),
    tasks: impact.tasks.map((task) => ({ ...task, requirements: [...task.requirements], sources: [...task.sources] })),
  };
}

function readCached(file: string): SpecAnalysis | undefined {
  try {
    const parsed = SpecAnalysisSchema.safeParse(JSON.parse(readFileSync(file, "utf8")));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

/** The first message of a phase session: the spec folder, the document to write, and the request. */
export function phaseMessage(input: { readonly spec: Pick<Loaded, "rel" | "state">; readonly document: SpecDocument; readonly prompt?: string | undefined; readonly regenerate?: { readonly changed: readonly SpecDocument[]; readonly analysis: SpecAnalysis } | undefined }): string {
  const { spec, document, prompt, regenerate } = input;
  const documents = WORKFLOW_DOCUMENTS[spec.state.workflow];
  const before = documents.slice(0, documents.indexOf(document)).map((name) => `\`${fileOf(name)}\``);
  const lines = [`Spec folder: \`${spec.rel}\` (workflow: ${spec.state.workflow}).`];
  switch (document) {
    case "plan":
      lines.push("Write the plan as your reply: Goal, Findings, Steps, Verification, Risks. Mermaide saves your reply as `plan.md` for the user to approve. Don't change any file.");
      break;
    case "bugfix":
      lines.push(
        "Reproduce the bug and find its root cause, and write them to `bugfix.md` in the spec folder. Don't fix it yet: the user approves bugfix.md first.",
        "Record the reproduction in its Reproduction section as one line, `Command: `<command>``, that runs your failing test or script from the workspace root. Mermaide runs it on the unfixed code, and it has to fail; bugfix.md is approved only then.",
      );
      break;
    default:
      lines.push(`Write \`${fileOf(document)}\` in the spec folder${before.length > 0 ? `, from the approved ${list(before)}` : ""}.`);
  }
  if (prompt) lines.push("", PHASE_REQUEST_HEADING, prompt);
  if (regenerate) {
    const { analysis } = regenerate;
    lines.push("", `${list(regenerate.changed.map((name) => `\`${fileOf(name)}\``))} changed since it was approved, and the user accepted the change. Update \`${fileOf(document)}\` where it depends on the change, and keep the rest as it is.`);
    if (analysis.changedRequirements.length > 0) lines.push(`Changed requirements: ${analysis.changedRequirements.map((change) => `${change.id} (${change.kind})`).join(", ")}.`);
    if (analysis.summary) lines.push(`Summary: ${analysis.summary}`);
    const affected = document === "design" ? analysis.designSections.map((section) => `- ${section.path}${section.reason ? `: ${section.reason}` : ""}`) : document === "tasks" ? analysis.tasks.map((task) => `- ${task.id ?? task.title}${task.reason ? `: ${task.reason}` : ""}`) : [];
    if (affected.length > 0) lines.push("Likely affected:", ...affected);
  }
  lines.push("", PHASE_REVIEW_INSTRUCTION);
  return lines.join("\n");
}

/** The build turn's prompt: carry out the attached, approved plan. */
export function executeMessage(input: { readonly file: string; readonly sha256: string; readonly truncated: boolean }): string {
  return [
    `Carry out the approved plan attached below (\`${input.file}\`, SHA-256 ${input.sha256.slice(0, 12)}).${input.truncated ? " It was cut to fit: read the rest from the file." : ""}`,
    "Follow its Steps in order, keep to its scope, and run the commands under its Verification. If a step turns out to be wrong, say why and what you did instead. Don't edit the plan.",
    "Finish with a short report: what changed, and the verification results.",
  ].join("\n");
}

/** The turn that carries requested changes to the phase session. */
export function feedbackMessage(input: { readonly spec: Pick<Loaded, "rel" | "state">; readonly document: SpecDocument; readonly feedback: string; readonly withContext: boolean }): string {
  const { spec, document, feedback } = input;
  const update = document === "plan" ? "Reply with the revised plan in full; Mermaide saves it as `plan.md`." : `Update \`${fileOf(document)}\` in the spec folder, then stop for review.`;
  const context = input.withContext ? [phaseMessage({ spec, document }), ""] : [];
  return [...context, `Changes requested on \`${fileOf(document)}\` (spec folder \`${spec.rel}\`):`, "", feedback, "", update].join("\n");
}
