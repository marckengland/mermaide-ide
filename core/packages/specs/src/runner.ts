// The spec task runner (task 5.5, R3.4, R3.5; design: "Task execution"). One task:
//
//   1. The task's session: the `spec-task-exec` agent in its own autopilot session (its own
//      history, like a 3.9 subagent's child session), with the model pinned for the whole run.
//      The model: the run's request, else the task's `_Role:_` chain, else the `default` role's;
//      the pick and where it came from go into the receipt, and every turn names it.
//   2. PreTaskExec (`SpecTaskHooks.taskStarting`) in that session. A block stops the task with
//      the hook's reason.
//   3. The task is marked in progress in tasks.md (5.1's writer), and its parents roll up.
//   4. The first turn carries the task's context (`context.ts`), within the token budget.
//   5. When the turn ends, the verifier runs (`verifier.ts`). A failure goes back to the same
//      session as the next turn, up to `maxAttempts` (the run's, else spec.json's, else the
//      runner's, else 3). Then the task fails and a `task` attention card is raised; a verifier
//      that couldn't run (project.json, the policy) raises it at once.
//   6. PostTaskExec with the outcome, then the receipt goes into spec.json (`runs`), then the
//      checkbox: completed when it passed, else back to what it was. Parents roll up.
//
// "Run all" runs the required tasks one at a time in dependency order (`graph.ts`), skips the
// completed ones (so running it again resumes), and stops at the first task that doesn't pass.
// Tasks don't run in parallel: that needs a worktree per task (design, R21), which isn't here yet.
// Cancelling (`stop`, `close`, or the caller's signal) aborts the running turn and the verifier
// through one AbortSignal chain: runner → run → task.
import { randomUUID } from "node:crypto";
import type { JobStore, JobLease, JobRecord } from "@mermaide/storage";
import { constants, closeSync, existsSync, fstatSync, lstatSync, openSync, readFileSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import { relativeInside } from "@mermaide/policy";
import { MAX_REFERENCE_CHARS, SpecIdSchema, TaskReceipt as TaskReceiptSchema } from "@mermaide/protocol";
import { readBoardInputHash } from "./board-input.ts";
import type { Attention, AttentionId, CreateSessionRequest, CreateTurnRequest, ReferencePart, Result, Session, SessionId, SpecRunState, TaskAttempt, TaskCheck, TaskEvent, TaskModelSource, TaskOutcome, TaskReceipt, Turn, TurnId } from "@mermaide/protocol";
import { DEFAULT_TASK_CONTEXT_TOKENS, namedPaths, taskCandidatePaths, quickSpecSections, taskContext, taskRequirements, type NamedFile } from "./context.ts";
import type { SpecError, SpecLocation, SpecTarget } from "./engine.ts";
import { emptySourceIdentity, normalizedCheckedInputs, receiptEvidenceKey, type SourceIdentity, type SourceIdentityPort, type VerificationEvidence } from "./evidence.ts";
import { dependencyWaves, runOrder, taskParents } from "./graph.ts";
import { withoutTaskStatuses } from "./impact.ts";
import { workflowSessionType } from "./phases.ts";
import { documentHash, readSpecState, updateSpecState, type TaskRun } from "./spec-state.ts";
import { readTasksFile, writeTaskStatus } from "./tasks-file.ts";
import { findTask, serializeTasks, taskLines, taskTestMappings, type Task, type TasksDocument, type TaskStatus } from "./tasks.ts";
import { isSafeTestPattern, type Verification, type VerifyInput } from "./verifier.ts";

export const DEFAULT_MAX_ATTEMPTS = 3;
export const MAX_ATTEMPTS_LIMIT = 10;
/** The agent that implements a spec task (task 5.2). */
export const TASK_AGENT = "spec-task-exec";
/** Receipts kept per task in spec.json; older ones drop off. */
const RUNS_KEPT = 20;
/** A kept check's output: failures keep their last characters, passes none. */
const KEPT_OUTPUT_CHARS = 1_000;
const REASON_CHARS = 2_000;
const ROLE_NAME = /^[a-z][a-z0-9-]*$/;
const TEST_FILE = /(^|\/)(test|tests|__tests__)\/|[._-](test|spec)\.[A-Za-z0-9]+$|(^|\/)test_[^/]+\.py$|_test\.(go|py|rs)$/;

type HostError = { readonly kind: string; readonly message: string };

/** What the runner needs from the agent engine (`Engine` has this shape: its session, turn, and subagent methods). */
export interface TaskSessionHost {
  createSession(input: CreateSessionRequest): Result<Session, HostError>;
  getSession(id: SessionId): Result<Session, HostError>;
  readonly turns: {
    submit(sessionId: SessionId, input: CreateTurnRequest, inheritedPermissions?: undefined, inheritedToolTags?: undefined, deferred?: boolean): Result<Turn, HostError>;
    dispatch?(turnId: TurnId): void;
    raiseAttention(input: { readonly kind: "task"; readonly sessionId: SessionId; readonly turnId?: TurnId | null; readonly source: string; readonly summary: string; readonly detail: Extract<Attention, { kind: "task" }>["detail"] }): Result<Attention, HostError>;
    whenResolved(id: AttentionId, signal?: AbortSignal): Promise<Attention | undefined>;
  };
  /** 3.9's child-session machinery: wait for a turn, stop it, and the files it edited. */
  whenEnded(turnId: TurnId, signal: AbortSignal): Promise<Turn | undefined>;
  abort(turnId: TurnId): void;
  editedFiles(turnId: TurnId): readonly string[];
}

/** `SpecTaskHooks` (hooks/service.ts), structurally. */
export interface TaskHooks {
  taskStarting(input: { readonly sessionId: string; readonly task: { readonly spec: string; readonly id: string; readonly title?: string; readonly requirements?: readonly string[] } }, signal?: AbortSignal): Promise<{ readonly decision: "run" } | { readonly decision: "block"; readonly reason: string; readonly cause: { readonly hooks: readonly string[] } }>;
  taskFinished(input: { readonly sessionId: string; readonly task: { readonly spec: string; readonly id: string; readonly title?: string; readonly requirements?: readonly string[]; readonly outcome: "done" | "failed" } }, signal?: AbortSignal): Promise<{ readonly fired: readonly string[]; readonly suppressed: readonly string[] }>;
}

export interface TaskRunnerOptions {
  /** Same SQLite connection as host turns; callbacks commit before dispatch. */
  readonly jobs?: JobStore;
  /** Temporary invocation constraints cannot be substituted after owner loss. */
  readonly recoverable?: boolean;
  readonly git?: {
    prepare(spec: { id: string; root: string; git?: SpecLocation["state"]["git"] }, signal?: AbortSignal): Promise<string | null>;
    commit(input: { token: string | null; task: { id: string; title: string; requirements: readonly string[] }; files: readonly string[]; sessionId?: string; current?: (committedRevision?: string) => Promise<boolean> }, signal?: AbortSignal): Promise<string | null>;
  };
  readonly workspace: string;
  readonly host: TaskSessionHost;
  /** The spec engine: where a spec is, and its status (which moves it to `done`). */
  readonly specs: {
    locate(target: SpecTarget): Result<SpecLocation, SpecError>;
    status(target: SpecTarget): Result<unknown, SpecError>;
    preserveTaskApproval?(target: SpecTarget, content: string): Result<void, SpecError>;
    approvedTaskText?(sha256: string): string | undefined;
  };
  readonly verifier: { verify(input: VerifyInput): Promise<Verification> };
  /** Optional independent review is the final check after the project verifier passes. */
  readonly codeReviewCurrent?: (sessionId:SessionId,signal:AbortSignal) => Promise<boolean>;
  readonly codeReview?: (input: {sessionId:SessionId;turnId:TurnId;context:string;signal:AbortSignal}) => Promise<TaskCheck|null>;
  /** External tasks cannot pass while their direct edits are rejected or lack a review decision. */
  readonly reviewDecision?: (turnId: TurnId) => "approved" | "rejected" | "pending" | "none";
  /** When configured, the checked inputs must remain current through task completion. */
  readonly sourceIdentity?: SourceIdentityPort;
  /** Supplemental receipt provenance. The source guard does not depend on archive writes. */
  readonly evidenceStore?: { put(evidence: VerificationEvidence): void };
  readonly hooks?: TaskHooks;
  /** A role's model chain (`roles:` in models.yaml); the first model is pinned. */
  readonly roleChain?: (role: string) => readonly string[];
  /** Resolve against current reviewed settings and credential availability before pinning the task. */
  readonly selectModel?: (input: { readonly model: string | null; readonly taskRole: string | null; readonly agent: string; readonly files: readonly string[] }) => Promise<{ readonly model: string | null; readonly role: string | null; readonly source: TaskModelSource }>;
  readonly routing?: {
    bind(input: { readonly sessionId: SessionId; readonly model: string | null; readonly role: string | null; readonly source: TaskModelSource; readonly id: string }): void;
    verified(input: { readonly sessionId: SessionId; readonly turnId: TurnId; readonly passed: boolean }): void;
    model(sessionId: SessionId): string | null;
  };
  /** The steering the task session's system prompt will carry, to count against the budget and list. */
  readonly steering?: (input: { readonly prompt: string; readonly files: readonly string[] }) => readonly { readonly label: string; readonly text: string }[];
  /** Whether a named file may be attached (the read policy and exclusions, R38). Without it, files are named, not attached. */
  readonly readAccess?: (absolute: string) => { readonly allowed: true } | { readonly allowed: false; readonly reason: string };
  /** The engine's `estimateTokens`. */
  readonly estimate: (text: string) => number;
  readonly budgetTokens?: number;
  readonly maxAttempts?: number;
  readonly clock?: () => number;
  readonly log?: (message: string, data: Readonly<Record<string, unknown>>) => void;
  /** Each step of a run, for the Core's `mermaide.task` SSE event. It mustn't throw. */
  readonly onEvent?: (event: TaskEvent) => void;
}

export interface RunRequest {
  readonly inputHash?: string | undefined;
  readonly operationKey?: string | undefined;
  readonly model?: string | null | undefined;
  readonly maxAttempts?: number | undefined;
  readonly signal?: AbortSignal;
}

export interface TaskRunReport {
  readonly receipt: TaskReceipt;
  /** Set when the receipt couldn't be saved (the checkbox then wasn't changed). */
  readonly receiptError: string | null;
}
export interface RunAllReport {
  /** The tasks run, in order. */
  readonly runs: readonly TaskRunReport[];
  /** The completed tasks skipped. */
  readonly skipped: readonly string[];
  /** `done`: every required task is completed; `stopped_on_failure`: `failedTask` didn't pass; `stopped`: cancelled. */
  readonly outcome: "done" | "stopped_on_failure" | "stopped";
  readonly failedTask: string | null;
  /** Why tasks.md's Task Dependency Graph wasn't read as written (`graph.ts`), or null. */
  readonly graphProblem: string | null;
}

/** A spec's task run now (the protocol's `SpecRunState`). */
export type RunState = SpecRunState;
type RunMode = NonNullable<RunState["mode"]>;

/** A run that started: its state then, and its report when it ends. */
export interface StartedRun {
  readonly state: RunState;
  readonly done: Promise<Result<RunAllReport, SpecError>>;
}

interface TaskCheckpoint {
  taskId: string; sessionId: SessionId; pinned: { model: string | null; role: string | null; source: TaskModelSource };
  startedAt: string; previous: TaskStatus; phase: "preparing" | "ready" | "attempt" | "post";
  reconciled?: boolean;
  gitToken: string | null; prompt: string; references?: ReferencePart[]; turns: TurnId[]; attempts: TaskAttempt[]; attempt: number;
}
interface RunCheckpoint { completed: string[]; current?: TaskCheckpoint }
interface DurableRun { sourceHash: string; id: string; lease?: JobLease | undefined; checkpoint: RunCheckpoint }
class DurableSuspended extends Error {}
interface Running {
  durable?: DurableRun;

  readonly operationKey?: string;
  readonly taskId?: string | undefined;
  done?: Promise<Result<RunAllReport, SpecError>>;
  readonly controller: AbortController;
  readonly graphProblem: string | null;
  state: { mode: RunMode; current: { task: string; sessionId: SessionId | null; turnId: TurnId | null; attempt: number } | null; queue: string[] };
}

const conflict = (message: string): Result<never, SpecError> => ({ ok: false, error: { kind: "conflict", message } });
const clip = (text: string, max: number): string => (text.length > max ? `${text.slice(0, max - 1)}…` : text);
const toSlash = (file: string): string => file.split(path.sep).join("/");

export class TaskRunner {
  readonly #options: TaskRunnerOptions;
  readonly #jobOwner = randomUUID();
  readonly #clock: () => number;
  readonly #abort = new AbortController();
  readonly #running = new Map<string, Running>();
  readonly #taskSessions = new Map<string, { readonly specId: string; readonly taskId: string; readonly agentRunId: string; readonly taskIds: readonly string[]; readonly requirementIds: readonly string[] }>();
  readonly #pending = new Set<Promise<unknown>>();

  constructor(options: TaskRunnerOptions) {
    this.#options = options;
    this.#clock = options.clock ?? Date.now;
  }

  /** Stop every run and stop watching task cards. */
  close(): void {
    this.#abort.abort();
  }

  /** Resolves when every run and card watch started so far has finished. */
  get busy(): boolean { return this.#pending.size > 0 || this.#running.size > 0; }

  async idle(): Promise<void> {
    while (this.#pending.size > 0) await Promise.allSettled([...this.#pending]);
  }

  /** The spec's run now; idle (`mode` null) when nothing runs. */
  state(target: SpecTarget): Result<RunState, SpecError> {
    const located = this.#options.specs.locate(target);
    if (!located.ok) return located;
    return { ok: true, value: this.#stateOf(located.value) };
  }

  /** Attribution is bound before a turn starts, including calls made while it streams. */
  usageContext(sessionId: string): { readonly specId: string; readonly taskId: string; readonly agentRunId: string } | undefined {
    const context = this.#taskSessions.get(sessionId);
    return context ? { specId: context.specId, taskId: context.taskId, agentRunId: context.agentRunId } : undefined;
  }

  compactionContext(sessionId: string): { readonly taskIds: readonly string[]; readonly requirementIds: readonly string[] } | undefined {
    const context = this.#taskSessions.get(sessionId);
    return context ? { taskIds: [...context.taskIds], requirementIds: [...context.requirementIds] } : undefined;
  }

  /** Cancel the spec's run; `stopped` is false when nothing runs. The run ends with a `stopped` event. */
  stop(target: SpecTarget, operationKey?: string): Result<{ readonly stopped: boolean; readonly run: RunState }, SpecError> {
    const located = this.#options.specs.locate(target);
    if (!located.ok) return located;
    const running = this.#running.get(keyOf(located.value));
    if (operationKey !== undefined && running?.operationKey !== operationKey) return conflict("That task execution is no longer active.");
    if (running?.durable) this.#options.jobs?.cancel(running.durable.id,this.#clock());
    running?.controller.abort();
    return { ok: true, value: { stopped: running !== undefined, run: this.#stateOf(located.value) } };
  }

  /** A spec's receipts from spec.json, oldest first (one task's with `task`). */
  receipts(target: SpecTarget, task?: string): Result<TaskReceipt[], SpecError> {
    if (!SpecIdSchema.safeParse(target.id).success) return { ok: false, error: { kind: "not_found", message: "No such spec" } };
    for (const root of target.root ? [target.root] : [".mermaide/specs", ".kiro/specs"] as const) {
      const folder = path.join(this.#options.workspace, root, target.id);
      if (!existsSync(folder) || relativeInside(this.#options.workspace, folder) === undefined) continue;
      const file = path.join(folder, "spec.json");
      const allowed = (absolute: string) => this.#options.readAccess?.(absolute).allowed ?? true;
      if (!allowed(file)) return { ok: false, error: { kind: "unavailable", message: "The task receipts are unavailable under the current read policy." } };
      if (!existsSync(file)) return { ok: true, value: [] };
      let descriptor: number | undefined;
      try {
        const real = realpathSync.native(file);
        if (relativeInside(this.#options.workspace, real) === undefined || !allowed(real) || !lstatSync(real).isFile()) return { ok: false, error: { kind: "unavailable", message: "The task receipts are unavailable under the current read policy." } };
        descriptor = openSync(real, constants.O_RDONLY | constants.O_NOFOLLOW);
        const before = fstatSync(descriptor);
        if (!before.isFile() || before.size > 16 * 1024 * 1024) return { ok: false, error: { kind: "storage", message: "The task receipt metadata is unavailable or too large." } };
        const text = readFileSync(descriptor, "utf8");
        const after = fstatSync(descriptor);
        if (before.size !== after.size || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs || realpathSync.native(file) !== real || !allowed(file) || !allowed(real)) return { ok: false, error: { kind: "unavailable", message: "The task receipts changed while being read." } };
        const read = readSpecState(file, text);
        if (!read.ok) return conflict("The task receipts cannot be read until spec.json is fixed.");
        const runs = Object.entries(read.state.runs ?? {}).filter(([id]) => task === undefined || id === task);
        return { ok: true, value: runs.flatMap(([id, list]) => list.flatMap((run) => receiptOf({ spec: target.id, root, task: id, run }) ?? [])) };
      } catch { return { ok: false, error: { kind: "storage", message: "The task receipt metadata cannot be read right now." } }; }
      finally { if (descriptor !== undefined) closeSync(descriptor); }
    }
    return { ok: false, error: { kind: "not_found", message: "No such spec" } };
  }

  /** Run one task; a task with sub-tasks runs its required sub-tasks in order. */
  async runTask(target: SpecTarget & { readonly task: string }, request: RunRequest = {}): Promise<Result<RunAllReport, SpecError>> {
    return this.#run(target, "task", request, target.task);
  }

  /** Run every required task not yet completed, in dependency order, stopping at the first that doesn't pass. */
  async runAll(target: SpecTarget, request: RunRequest = {}): Promise<Result<RunAllReport, SpecError>> {
    return this.#run(target, "all", request, undefined);
  }

  /** Start `runTask` and return once it's running (or refused): what the Core's route answers with. */
  startTask(target: SpecTarget & { readonly task: string }, request: RunRequest = {}): Result<StartedRun, SpecError> {
    return this.#start(target, "task", request, target.task);
  }

  /** Start `runAll` and return once it's running (or refused). */
  startAll(target: SpecTarget, request: RunRequest = {}): Result<StartedRun, SpecError> {
    return this.#start(target, "all", request, undefined);
  }

  cancelJob(id: string): void {
    for (const running of this.#running.values()) if (running.durable?.id === id) running.controller.abort();
  }

  /** Only normal Core startup calls this; diagnostics never dispatch accepted work. */
  recover(): void {
    if (this.#options.recoverable === false) return;
    for (const job of this.#options.jobs?.recoverable("spec") ?? []) {
      const payload = job.payload as { target: SpecTarget; mode: RunMode; request: Omit<RunRequest,"signal">; taskId?: string; sourceHash: string; recoverable?: boolean; approvals: SpecLocation["state"]["approvals"] };
      const located = this.#runnable(payload.target,payload.approvals);
      if (located.ok && this.#running.has(keyOf(located.value))) continue;
      let recoverJob = job;
      const checkpoint = job.checkpoint as RunCheckpoint;
      if (located.ok && checkpoint.current?.phase === "post") {
        const current = checkpoint.current, receipts = this.receipts(payload.target);
        const receipt = receipts.ok ? receipts.value.find(item => item.task === current.taskId && item.sessionId === current.sessionId && item.startedAt === current.startedAt && item.outcome === "passed" && item.verification === "passed") : undefined;
        if (receipt && receipt.attemptResults?.length) {
          const attempt = receipt.attemptResults.at(-1)!.attempt;
          recoverJob = {...job,checkpoint:{...checkpoint,current:{...current,phase:"attempt",reconciled:true,gitToken:null,attempt,attempts:current.attempts.filter(item=>item.attempt<attempt)}}};
        }
      }
      let sourceMatches = false;
      try { sourceMatches = located.ok && payload.sourceHash === this.#durableSource(located.value); } catch { /* Unreadable inputs cannot recover. */ }
      if (payload.recoverable === false || !located.ok || !sourceMatches || (recoverJob.checkpoint as RunCheckpoint).current?.phase === "preparing" || (recoverJob.checkpoint as RunCheckpoint).current?.phase === "post") {
        this.#options.jobs!.block(job.id,this.#clock());
        continue;
      }
      this.#start(payload.target,payload.mode,payload.request,payload.taskId,undefined,recoverJob);
    }
  }

  #durableSource(spec: SpecLocation): string { return readBoardInputHash({directory:spec.dir,quick:spec.state.workflow === "quick",readAllowed:file=>this.#options.readAccess?.(file).allowed ?? true,allowMissing:true}); }

  #saveJob(running: Running): void {
    const work = running.durable, jobs = this.#options.jobs;
    if (!work?.lease || !jobs || jobs.get(work.id)?.status === "cancelled") return;
    jobs.checkpoint(work.id,work.lease,work.checkpoint,this.#clock());
  }

  #suspend(signal: AbortSignal): void { if (this.#options.jobs && signal.aborted && (this.#abort.signal.aborted || signal.reason instanceof DurableSuspended)) throw new DurableSuspended(); }

  // ── Internals ────────────────────────────────────────────────────────────────

  #stateOf(spec: SpecLocation): RunState {
    const running = this.#running.get(keyOf(spec));
    const base = { id: spec.ref.id, root: spec.ref.root };
    if (running) return { ...base, ...(running.operationKey ? { operationKey: running.operationKey } : {}), mode: running.state.mode, current: running.state.current ? { ...running.state.current } : null, queue: [...running.state.queue], graphProblem: running.graphProblem };
    const read = readTasksFile(path.join(spec.dir, "tasks.md"));
    return { ...base, mode: null, current: null, queue: [], graphProblem: read.ok ? (dependencyWaves(read.document)?.problem ?? null) : null };
  }

  #emit(spec: SpecLocation, event: DistributiveOmit<TaskEvent, "id" | "root">): void {
    const full: TaskEvent = { ...event, id: spec.ref.id, root: spec.ref.root };
    try {
      this.#options.onEvent?.(full);
    } catch (error) {
      this.#options.log?.("a task event's listener failed", { spec: spec.rel, reason: event.reason, error: error instanceof Error ? error.message : String(error) });
    }
  }

  async #run(target: SpecTarget, mode: RunMode, request: RunRequest, taskId: string | undefined, reuse?: SessionId): Promise<Result<RunAllReport, SpecError>> {
    const started = this.#start(target, mode, request, taskId, reuse);
    return started.ok ? started.value.done : started;
  }

  #start(target: SpecTarget, mode: RunMode, request: RunRequest, taskId: string | undefined, reuse?: SessionId, restoredJob?: JobRecord): Result<StartedRun, SpecError> {
    const located = this.#runnable(target);
    if (!located.ok) return located;
    const spec = located.value;
    const key = keyOf(spec);
    if (request.operationKey) {
      const active = this.#running.get(key);
      if (active?.operationKey === request.operationKey) {
        if (mode !== "task" || active.taskId !== taskId || !active.done) return conflict("Execution identity belongs to a different task.");
        return { ok: true, value: { state: this.#stateOf(spec), done: active.done } };
      }
      const receipts = this.receipts(spec.ref);
      if (!receipts.ok) return receipts;
      const receipt = receipts.value.findLast(item => item.operationKey === request.operationKey);
      // Only a resolved task card can explicitly retry within an existing Board execution.
      if (receipt && !restoredJob && reuse === undefined) {
        if (mode !== "task" || receipt.task !== taskId) return conflict("Execution identity belongs to a different task.");
        return { ok: true, value: { state: this.#stateOf(spec), done: Promise.resolve({ ok: true, value: { runs: [{ receipt, receiptError: null }], skipped: [], outcome: receipt.outcome === "passed" ? "done" : "stopped_on_failure", failedTask: receipt.outcome === "passed" ? null : receipt.task, graphProblem: null } }) } };
      }
      if (mode !== "task" || !taskId) return conflict("Execution identity requires one leaf task.");
    }
    if (this.#running.has(key)) return conflict(`${spec.rel} is already running tasks: stop that run first.`);
    const read = readTasksFile(path.join(spec.dir, "tasks.md"));
    if (!read.ok) return { ok: false, error: { kind: read.reason === "missing" ? "not_found" : "storage", message: read.message } };
    let queue: Task[];
    let graphProblem: string | null = null;
    // "Run all" and a parent's run resume: completed tasks are skipped. A task run on its own runs again.
    let resume = true;
    if (taskId === undefined) {
      ({ tasks: queue, graphProblem } = runOrder(read.document));
    } else {
      const task = findTask(read.document, { id: taskId });
      if (!task) return { ok: false, error: { kind: "not_found", message: `${spec.rel}tasks.md has no task ${taskId}` } };
      if (task.children.length === 0) queue = [task];
      else if (request.operationKey) return conflict("Execution identity requires one leaf task.");
      else ({ tasks: queue, graphProblem } = runOrder(read.document, task));
      resume = task.children.length > 0;
      if (queue.length === 0) return conflict(`Task ${taskId} has no required sub-tasks to run.`);
    }
    if (graphProblem !== null) this.#options.log?.("tasks.md's Task Dependency Graph wasn't read as written", { spec: spec.rel, problem: graphProblem });
    const maxAttempts = request.maxAttempts ?? spec.state.maxAttempts ?? this.#options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
    if (!Number.isInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > MAX_ATTEMPTS_LIMIT) return { ok: false, error: { kind: "invalid_input", message: `maxAttempts: a whole number from 1 to ${MAX_ATTEMPTS_LIMIT}` } };
    // The run's signal: the runner's, the caller's, and `stop`.
    const controller = new AbortController();
    const signal = AbortSignal.any([this.#abort.signal, controller.signal, ...(request.signal ? [request.signal] : [])]);
    let durable: DurableRun | undefined;
    if (this.#options.jobs) {
      const { signal: _signal, ...requestData } = request;
      const savedRequest = {...requestData,maxAttempts};
      try {
        const sourceHash = restoredJob ? (restoredJob.payload as {sourceHash:string}).sourceHash : this.#durableSource(spec);
        const job = restoredJob ?? this.#options.jobs.create({ id: `job_${randomUUID()}`, kind: "spec", scope: key, payload: { target: spec.ref, mode, sourceHash, recoverable:this.#options.recoverable !== false, request: savedRequest, ...(taskId ? {taskId} : {}), approvals: spec.state.approvals }, now: this.#clock() });
        durable = { sourceHash, id: job.id, checkpoint: { completed: [], ...(restoredJob ? job.checkpoint as RunCheckpoint : {}) } };
      } catch { return conflict("This spec already has durable work; resume or cancel that job first."); }
    }
    const running: Running = { ...(durable ? {durable} : {}), controller, graphProblem, ...(request.operationKey ? { operationKey: request.operationKey, taskId } : {}), state: { mode, current: null, queue: queue.flatMap((task) => task.id ?? []) } };
    this.#running.set(key, running);
    const state = this.#stateOf(spec);
    const report = (fields: Omit<RunAllReport, "graphProblem">): Result<RunAllReport, SpecError> => ({ ok: true, value: { ...fields, graphProblem } });
    const loop = async (): Promise<Result<RunAllReport, SpecError>> => {
      const runs: TaskRunReport[] = [];
      const skipped: string[] = [];
      let heartbeat: ReturnType<typeof setInterval> | undefined;
      try {
        if (durable) {
          while (!durable.lease) {
            this.#suspend(signal);
            if (signal.aborted || this.#options.jobs!.get(durable.id)?.status === "cancelled") return report({runs,skipped,outcome:"stopped",failedTask:null});
            durable.lease = this.#options.jobs!.claim(durable.id,this.#jobOwner,this.#clock());
            if (!durable.lease) await new Promise<void>(resolve => setTimeout(resolve,100));
          }
          heartbeat = setInterval(() => { if (!durable!.lease) return; try { this.#options.jobs!.heartbeat(durable!.id,durable!.lease,this.#clock()); } catch { controller.abort(new DurableSuspended()); } },3000);
          heartbeat.unref();
          this.#saveJob(running);
        }
        for (const task of queue) {
          if (durable && this.#options.jobs!.control().paused && durable.checkpoint.completed.length > 0) {
            if (durable.lease) this.#options.jobs!.release(durable.id,durable.lease,this.#clock());
            durable.lease = undefined;
            while (!durable.lease) {
              this.#suspend(signal);
              if (signal.aborted || this.#options.jobs!.get(durable.id)?.status === "cancelled") return report({runs,skipped,outcome:"stopped",failedTask:null});
              durable.lease = this.#options.jobs!.claim(durable.id,this.#jobOwner,this.#clock());
              if (!durable.lease) await new Promise<void>(resolve=>setTimeout(resolve,100));
            }
          }
          const id = task.id ?? "";
          if (durable?.checkpoint.completed.includes(id)) { skipped.push(id); continue; }
          running.state.queue = running.state.queue.filter((queued) => queued !== id);
          const now = readTasksFile(path.join(spec.dir, "tasks.md"));
          const current = (now.ok ? findTask(now.document, { id }) : undefined) ?? task;
          if (resume && current.status === "completed" && durable?.checkpoint.current?.taskId !== id) {
            skipped.push(id);
            continue;
          }
          if (signal.aborted) return report({ runs, skipped, outcome: "stopped", failedTask: id });
          running.state.current = { task: id, sessionId: null, turnId: null, attempt: 0 };
          const one = await this.#runOne({ spec, taskId: id, request, maxAttempts, signal, running, reuse: queue.length === 1 ? reuse : undefined });
          if (!one.ok) return one;
          this.#suspend(signal);
          runs.push(one.value);
          const { receipt } = one.value;
          this.#emit(spec, { reason: "finished", task: id, sessionId: receipt.sessionId, outcome: receipt.outcome, attempts: receipt.attempts, attentionId: receipt.attentionId, receiptSaved: one.value.receiptError === null });
          if (durable && one.value.receiptError === null && receipt.outcome === "passed") { durable.checkpoint.completed.push(id); delete durable.checkpoint.current; this.#saveJob(running); }
          if (receipt.outcome === "stopped") return report({ runs, skipped, outcome: "stopped", failedTask: id });
          if (receipt.outcome !== "passed" || one.value.receiptError !== null) return report({ runs, skipped, outcome: "stopped_on_failure", failedTask: id });
        }
        return report({ runs, skipped, outcome: "done", failedTask: null });
      } finally {
        if (heartbeat) clearInterval(heartbeat);
        if (durable?.lease) this.#options.jobs!.release(durable.id,durable.lease,this.#clock());
        this.#running.delete(key);
        // The spec's status moves it to `done` when every required task is.
        this.#options.specs.status(spec.ref);
      }
    };
    const work = (async (): Promise<Result<RunAllReport, SpecError>> => {
      const result = await loop().catch((error: unknown): Result<RunAllReport, SpecError> => ({ ok: false, error: { kind: error instanceof DurableSuspended ? "unavailable" : "storage", message: error instanceof DurableSuspended ? "Durable work is suspended for Core shutdown; it will recover at startup." : error instanceof Error ? error.message : String(error) } }));
      if (durable && !this.#abort.signal.aborted && !(signal.reason instanceof DurableSuspended) && this.#options.jobs!.get(durable.id)?.status !== "cancelled") {
        const lease = this.#options.jobs!.claim(durable.id,this.#jobOwner,this.#clock(),15_000,true);
        if (lease) this.#options.jobs!.finish(durable.id,lease,result.ok && result.value.outcome === "done" ? "completed" : "blocked",this.#clock());
      }
      // The run's end, once the run state is idle again.
      if (!result.ok) {
        this.#options.log?.("a task run ended with an error", { spec: spec.rel, error: result.error.message });
        this.#emit(spec, { reason: "ended", outcome: "stopped_on_failure", failedTask: running.state.current?.task ?? null });
      } else if (result.value.outcome === "stopped") {
        this.#emit(spec, { reason: "stopped", task: result.value.failedTask });
      } else {
        this.#emit(spec, { reason: "ended", outcome: result.value.outcome, failedTask: result.value.failedTask });
      }
      return result;
    })();
    running.done = this.#track(work);
    return { ok: true, value: { state, done: running.done } };
  }

  #runnable(target: SpecTarget, expected?: SpecLocation["state"]["approvals"]): Result<SpecLocation, SpecError> {
    const located = this.#options.specs.locate(target);
    if (!located.ok) return located;
    const spec = located.value;
    if (spec.readOnly) return conflict(`${spec.rel}spec.json is from a newer version of Mermaide and is read-only until Mermaide is updated.`);
    if (spec.state.phase !== "executing" && spec.state.phase !== "done") {
      return conflict(spec.state.phase === "stale" ? `The spec is stale: approve or regenerate the changed documents before running tasks.` : `The spec is in its ${spec.state.phase} phase: approve tasks.md before running tasks.`);
    }
    if (expected) {
      const hashes = (approvals: SpecLocation["state"]["approvals"]) => JSON.stringify(Object.entries(approvals).filter(([, approval]) => approval != null).sort(([a], [b]) => a.localeCompare(b)).map(([document, approval]) => [document, approval?.sha256]));
      if (hashes(expected) !== hashes(spec.state.approvals)) return conflict("The task's approved inputs changed while it was running. Start a new run with the current context.");
    }
    return located;
  }

  #track<T>(work: Promise<T>): Promise<T> {
    const tracked = work.finally(() => this.#pending.delete(tracked));
    this.#pending.add(tracked);
    return tracked;
  }

  #now(): string {
    return new Date(this.#clock()).toISOString();
  }

  /** The model for the task: the request's, else its role's chain, else the default role's. */
  #model(task: Task, request: RunRequest): { readonly model: string | null; readonly role: string | null; readonly source: TaskModelSource } {
    const asked = task.role?.trim().toLowerCase();
    const role = asked !== undefined && ROLE_NAME.test(asked) ? asked : null;
    if (request.model) return { model: request.model, role, source: "request" };
    const fromRole = role === null ? undefined : this.#options.roleChain?.(role)[0];
    if (fromRole) return { model: fromRole, role, source: "role" };
    const fromDefault = this.#options.roleChain?.("default")[0];
    if (fromDefault) return { model: fromDefault, role: role ?? "default", source: "default" };
    return { model: null, role, source: "none" };
  }

  async #runOne(input: { readonly spec: SpecLocation; readonly taskId: string; readonly request: RunRequest; readonly maxAttempts: number; readonly signal: AbortSignal; readonly running: Running; readonly reuse: SessionId | undefined }): Promise<Result<TaskRunReport, SpecError>> {
    const { taskId, maxAttempts, signal, running } = input;
    // spec.json as it is now: earlier tasks of the run have added their receipts.
    const fresh = this.#runnable(input.spec.ref, input.spec.state.approvals);
    if (!fresh.ok) return fresh;
    const spec = fresh.value;
    const matchingInputs = (): boolean => {
      if (running.durable) { try { if (running.durable.sourceHash !== this.#durableSource(spec)) return false; } catch { return false; } }
      if (!input.request.inputHash) return true;
      try { return readBoardInputHash({ directory: spec.dir, quick: spec.state.workflow === "quick", readAllowed: file => this.#options.readAccess?.(file).allowed ?? true }) === input.request.inputHash; }
      catch { return false; }
    };
    if (!matchingInputs()) return conflict("Queued approved source inputs changed before execution.");
    const tasksFile = path.join(spec.dir, "tasks.md");
    const read = readTasksFile(tasksFile);
    if (!read.ok) return { ok: false, error: { kind: "storage", message: read.message } };
    const task = findTask(read.document, { id: taskId });
    if (!task) return { ok: false, error: { kind: "not_found", message: `${spec.rel}tasks.md has no task ${taskId}` } };
    const saved = running.durable?.checkpoint.current;
    const restored = saved?.taskId === taskId ? saved : undefined;
    const startedAt = restored?.startedAt ?? this.#now();
    const started = Date.parse(startedAt);
    let pinned: { readonly model: string | null; readonly role: string | null; readonly source: TaskModelSource };
    if (restored) pinned = restored.pinned;
    else if (this.#options.selectModel) {
      let design: string | null = null;
      if (spec.state.workflow === "quick") design = quickSpecSections(serializeTasks(read.document)).design;
      else { try { design = readFileSync(path.join(spec.dir, "design.md"), "utf8"); } catch { /* absent design contributes no candidate paths */ } }
      try { pinned = await this.#options.selectModel({ model: input.request.model ?? null, taskRole: task.role?.trim().toLowerCase() ?? null, agent: TASK_AGENT, files: taskCandidatePaths({ tasks: read.document, task, design }) }); }
      catch (error) { return { ok: false, error: { kind: "unavailable", message: error instanceof Error ? error.message : "No usable model for this task." } }; }
    } else pinned = this.#model(task, input.request);
    const requirements = taskRequirements(read.document, task);
    const hookTask = { spec: spec.ref.id, id: taskId, title: task.title, requirements };

    // The task's session: its own history, the model pinned.
    let sessionId: SessionId;
    const reuseId = restored?.sessionId ?? input.reuse;
    const reused = reuseId === undefined ? undefined : this.#options.host.getSession(reuseId);
    if (restored && !reused?.ok) return conflict("The durable task session is no longer available.");
    if (reused?.ok) {
      sessionId = reused.value.id;
    } else {
      const created = this.#options.host.createSession({ title: clip(`${spec.ref.id}: task ${taskId} ${task.title}`, 200), type: workflowSessionType(spec.state.workflow), mode: pinned.model?.startsWith("external/") ? "supervised" : "autopilot", agent: TASK_AGENT, ...(pinned.model === null || this.#options.routing && pinned.source !== "request" ? {} : { model: pinned.model }) });
      if (!created.ok) return { ok: false, error: { kind: "unavailable", message: `The task's session couldn't be created: ${created.error.message}` } };
      sessionId = created.value.id;
    }
    try { this.#options.routing?.bind({ sessionId, ...pinned, id: startedAt }); }
    catch (error) { return { ok: false, error: { kind: "unavailable", message: error instanceof Error ? error.message : "Task routing could not be saved." } }; }
    this.#taskSessions.set(sessionId, { specId: `${spec.ref.root}/${spec.ref.id}`, taskId: `${spec.ref.root}/${spec.ref.id}#${taskId}`, agentRunId: `${sessionId}:${startedAt}`, taskIds: [taskId], requirementIds: requirements });
    running.state.current = { task: taskId, sessionId, turnId: null, attempt: 0 };
    this.#emit(spec, { reason: "started", mode: running.state.mode, task: taskId, sessionId, model: pinned.model });
    const base = { spec: spec.ref.id, root: spec.ref.root, task: taskId, title: clip(task.title, 500), executor: pinned.model?.startsWith("external/") ? `external:${pinned.model.slice(9)}` : "mermaide", sessionId, model: pinned.model, role: pinned.role, modelSource: pinned.source, maxAttempts, startedAt } as const;
    const finish = (fields: { readonly outcome: TaskOutcome; readonly attempts: readonly TaskAttempt[]; readonly verification: TaskReceipt["verification"]; readonly changedFiles: readonly string[]; readonly hooks: TaskReceipt["hooks"]; readonly reason: string | null; readonly attentionId: AttentionId | null }): TaskReceipt => ({
      ...base,
      ...(input.request.operationKey ? { operationKey: input.request.operationKey } : {}),
      ...(this.#options.routing ? { model: this.#options.routing.model(sessionId) ?? pinned.model } : {}),
      outcome: fields.outcome,
      attempts: fields.attempts.length,
      attemptResults: [...fields.attempts],
      verification: fields.verification,
      changedFiles: [...fields.changedFiles],
      hooks: fields.hooks,
      reason: fields.reason === null ? null : clip(fields.reason, REASON_CHARS),
      attentionId: fields.attentionId,
      at: this.#now(),
      durationMs: Math.max(0, Math.round(this.#clock() - started)),
    });

    // PreTaskExec.
    if (running.durable && !restored) {
      running.durable.checkpoint.current = { taskId,sessionId,pinned,startedAt,previous: task.status === "in_progress" ? "not_started" : task.status,phase:"preparing",gitToken:null,prompt:"",turns:[],attempts:[],attempt:1 };
      this.#saveJob(running);
    }
    const verdict = this.#options.hooks && !restored ? await this.#options.hooks.taskStarting({ sessionId, task: hookTask }, signal).catch((error: unknown) => ({ decision: "block" as const, reason: `The PreTaskExec hooks failed: ${error instanceof Error ? error.message : String(error)}`, cause: { hooks: [] } })) : ({ decision: "run" } as const);
    this.#suspend(signal);
    if (verdict.decision === "block") {
      const receipt = finish({ outcome: "blocked", attempts: [], verification: null, changedFiles: [], hooks: { pre: { decision: "block", reason: verdict.reason, hooks: [...verdict.cause.hooks] }, post: null }, reason: `A PreTaskExec hook blocked the task: ${verdict.reason}`, attentionId: null });
      return { ok: true, value: { receipt, receiptError: this.#saveReceipt(spec, receipt) } };
    }
    if (signal.aborted) {
      const receipt = finish({ outcome: "stopped", attempts: [], verification: null, changedFiles: [], hooks: { pre: { decision: "run", reason: null, hooks: [] }, post: null }, reason: "The run was stopped.", attentionId: null });
      return { ok: true, value: { receipt, receiptError: this.#saveReceipt(spec, receipt) } };
    }
    const pre = { decision: "run" as const, reason: null, hooks: [] };

    let gitToken: string | null = restored?.gitToken ?? null;
    try { if (!restored) gitToken = await this.#options.git?.prepare({ ...spec.ref, git: spec.state.git }, signal) ?? null; }
    catch (error) {
      this.#suspend(signal);
      const receipt = finish({ outcome: signal.aborted ? "stopped" : "blocked", attempts: [], verification: null, changedFiles: [], hooks: { pre, post: null }, reason: error instanceof Error ? error.message : "Git preparation failed.", attentionId: null });
      return { ok: true, value: { receipt, receiptError: this.#saveReceipt(spec, receipt) } };
    }

    // In progress, and the parents roll up.
    const preserved = this.#options.specs.preserveTaskApproval?.(spec.ref, serializeTasks(read.document));
    if (preserved && !preserved.ok) return preserved;
    this.#suspend(signal);
    const previous: TaskStatus = restored?.previous ?? (task.status === "in_progress" ? "not_started" : task.status);
    this.#setStatus(tasksFile, taskId, "in_progress");

    const marked = readTasksFile(tasksFile);
    const document = marked.ok ? marked.document : read.document;
    const context = this.#context(spec, document, findTask(document, { id: taskId }) ?? task);
    const turns: TurnId[] = [...(restored?.turns ?? [])];
    const attempts: TaskAttempt[] = [...(restored?.attempts ?? [])];
    let prompt = input.reuse !== undefined && reused?.ok ? `Run task ${taskId} again: the user asked for another round. Use the current approved context below; the verifier runs again when you stop.\n\n${context.prompt}` : context.prompt;
    if (restored) prompt = restored.prompt;
    let references: ReferencePart[] | undefined = restored ? restored.references : context.references;
    const checkpoint = (attempt: number, phase: TaskCheckpoint["phase"] = "ready") => {
      if (!running.durable) return;
      running.durable.checkpoint.current = { taskId,sessionId,pinned,startedAt,previous,phase,gitToken,prompt,...(restored?.reconciled ? {reconciled:true} : {}),...(references ? {references} : {}),turns:[...turns],attempts:[...attempts],attempt };
      this.#saveJob(running);
    };
    checkpoint(restored?.attempt ?? 1);
    let outcome: TaskOutcome = "failed";
    let verification: TaskReceipt["verification"] = null;
    let reason: string | null = null;
    let failedChecks: TaskCheck["name"][] = [];
    let checked: Awaited<ReturnType<TaskRunner["captureEvidenceInputs"]>> | undefined;
    const requiresStableSource = this.#options.sourceIdentity !== undefined;
    let evidenceCurrent = false;
    let reviewRequired = false;
    for (let attempt = restored?.attempt ?? 1; attempt <= maxAttempts; attempt++) {
      const ready = this.#runnable(spec.ref, spec.state.approvals);
      if (!ready.ok) { outcome = "blocked"; reason = ready.error.message; break; }
      if (!matchingInputs()) { outcome = "blocked"; reason = "Queued approved source inputs changed before the model request."; break; }
      running.state.current = { task: taskId, sessionId, turnId: null, attempt };
      const attemptStart = this.#clock();
      const attemptAt = this.#now();
      checkpoint(attempt);
      const admit = () => {
        const submitted = this.#options.host.turns.submit(sessionId, { prompt, agent: TASK_AGENT, ...(running.durable ? {operationKey: `${running.durable.id}:${taskId}:${attempt}`} : {}), ...(pinned.model === null || this.#options.routing && pinned.source !== "request" ? {} : { model: pinned.model }), ...(references && references.length > 0 ? { references } : {}) },undefined,undefined,running.durable !== undefined);
        if (submitted.ok && running.durable) {
          this.#options.jobs!.adopt(running.durable.id,submitted.value.id,running.durable.lease!,this.#clock());
          if (!turns.includes(submitted.value.id)) turns.push(submitted.value.id);
          checkpoint(attempt,"attempt");
        }
        return submitted;
      };
      const submitted = restored?.reconciled && attempt === restored.attempt ? {ok:true as const,value:{id:restored.turns.at(-1)!}} : this.#options.jobs ? this.#options.jobs.transaction(admit) : admit();
      if (submitted.ok && running.durable) this.#options.host.turns.dispatch?.(submitted.value.id);
      references = undefined;
      if (!submitted.ok) {
        outcome = "failed";
        reason = `The task's turn couldn't start: ${submitted.error.message}`;
        break;
      }
      const turnId = submitted.value.id;
      if (!turns.includes(turnId)) turns.push(turnId);
      running.state.current = { task: taskId, sessionId, turnId, attempt };
      this.#emit(spec, { reason: "attempt", task: taskId, sessionId, turnId, attempt, maxAttempts });
      const ended = await this.#whenEnded(turnId, signal);
      this.#suspend(signal);
      const record = (fields: Pick<TaskAttempt, "turn" | "verification"> & { readonly checks: readonly TaskCheck[] }): void => {
        attempts.push({ attempt, turnId, ...fields, ...(this.#options.routing ? { model: this.#options.routing.model(sessionId) ?? pinned.model } : {}), checks: fields.checks.map((check) => ({ ...check })), startedAt: attemptAt, durationMs: Math.max(0, Math.round(this.#clock() - attemptStart)) });
      };
      if (!ended || ended.state === "interrupted") {
        record({ turn: "interrupted", verification: null, checks: [] });
        outcome = "stopped";
        reason = signal.aborted ? "The run was stopped." : "The task's turn was stopped.";
        break;
      }
      if (ended.state === "failed") {
        record({ turn: "failed", verification: null, checks: [] });
        reason = `The task's turn failed: ${ended.error ?? "unknown error"}`;
        prompt = `Attempt ${attempt} of ${maxAttempts} ended with an error before the verifier could run: ${ended.error ?? "unknown error"}\n\nContinue task ${taskId}. The verifier runs when you stop.`;
        checkpoint(attempt+1);
        continue;
      }
      const changed = this.#changedFiles(turns);
      if (pinned.model?.startsWith("external/") && turns.some(id => this.#options.host.editedFiles(id).length > 0 && this.#options.reviewDecision?.(id) !== "approved")) {
        record({ turn: "completed", verification: null, checks: [] }); outcome = "blocked"; reason = "External task changes were rejected or their review is incomplete."; break;
      }
      checked = await this.captureEvidenceInputs(spec, signal);
      let result = await this.#options.verifier.verify({ pattern: linkedTests([...changed, ...namedPaths(taskLines(read.document, task).map((line) => line.text).join("\n"))]), sessionId, task: { spec: spec.ref.id, id: taskId }, signal });
      this.#suspend(signal);
      if (result.outcome === "passed" && this.#options.codeReview) {
        let review: TaskCheck | null;
        try { review = await this.#options.codeReview({ sessionId, turnId, context: context.prompt, signal }); }
        catch { review = { name: "review", command: "independent review", scope: "full", status: "error", exitCode: null, durationMs: 0, output: "Independent review was unavailable; no task pass is certified.", sandboxed: false }; }
        if (review) {
          reviewRequired = true;
          const checks = [...result.checks, review];
          result = signal.aborted ? { outcome: "stopped", checks } : review.status === "passed" ? { outcome: "passed", checks } : { outcome: "blocked", checks, reason: review.output || "Independent review did not pass." };
        }
      }
      const afterChecks = await this.captureEvidenceInputs(spec, signal);
      evidenceCurrent = checked.source.complete && afterChecks.source.complete && JSON.stringify(checked) === JSON.stringify(afterChecks);
      if (signal.aborted && result.outcome === "passed") result = { outcome: "stopped", checks: result.checks };
      if (result.outcome === "passed" && requiresStableSource && !evidenceCurrent) {
        const reason = checked.source.complete && afterChecks.source.complete
          ? "Source changed during verification. Rerun the task against the current files."
          : "The source snapshot was incomplete during verification. Rerun the task when the checked files are available.";
        result = { outcome: "blocked", checks: result.checks, reason };
      }
      if (result.outcome === "failed") this.#options.routing?.verified({ sessionId, turnId, passed: false });
      record({ turn: "completed", verification: result.outcome, checks: result.checks });
      failedChecks = result.checks.filter((check) => check.status !== "passed" && check.status !== "skipped").map((check) => check.name);
      this.#emit(spec, { reason: "verified", task: taskId, sessionId, attempt, verification: result.outcome, failedChecks: [...new Set(failedChecks)] });
      const eligible = this.#runnable(spec.ref, spec.state.approvals);
      if (!eligible.ok) {
        outcome = "blocked";
        verification = "failed";
        reason = eligible.error.message;
        break;
      }
      if (result.outcome === "skipped") {
        outcome = "blocked";
        verification = "skipped";
        reason = result.reason;
        break;
      }
      if (result.outcome === "passed") {
        outcome = "passed";
        verification = result.outcome;
        reason = null;
        break;
      }
      if (result.outcome === "stopped") {
        outcome = "stopped";
        reason = "The run was stopped.";
        break;
      }
      if (result.outcome === "blocked") {
        outcome = "blocked";
        verification = "failed";
        reason = result.reason;
        break;
      }
      verification = "failed";
      reason = result.summary;
      prompt = `Attempt ${attempt} of ${maxAttempts}: the verifier ran after your turn.\n\n${result.summary}`;
      checkpoint(attempt+1);
    }
    const changedFiles = this.#changedFiles(turns);

    this.#suspend(signal);
    checkpoint(maxAttempts,"post");
    // PostTaskExec, with the outcome (a stopped task didn't finish).
    let post: TaskReceipt["hooks"]["post"] = null;
    if (this.#options.hooks && !restored?.reconciled && outcome !== "stopped") {
      const fired = await this.#options.hooks.taskFinished({ sessionId, task: { ...hookTask, outcome: outcome === "passed" ? "done" : "failed" } }, this.#abort.signal).catch((error: unknown) => {
        this.#options.log?.("the PostTaskExec hooks failed", { spec: spec.rel, task: taskId, error: error instanceof Error ? error.message : String(error) });
        return { fired: [], suppressed: [] };
      });
      post = { fired: [...fired.fired], suppressed: [...fired.suppressed] };
    }

    // Hooks may change approved inputs too; never accept evidence against stale approval.
    if (outcome === "passed") {
      const eligible = this.#runnable(spec.ref, spec.state.approvals);
      if (!eligible.ok) { outcome = "blocked"; verification = "failed"; reason = eligible.error.message; }
    }
    if (outcome === "passed" && reviewRequired) {
      const reviewCurrent = await this.#options.codeReviewCurrent?.(sessionId, signal).catch(() => false);
      if (!reviewCurrent) {
        outcome = signal.aborted ? "stopped" : "blocked";
        verification = "failed";
        reason = "Independent review source or settings changed before task completion. Run verification and review again.";
      }
    }
    // Capture again after hooks and the review recheck. Only an unchanged, complete source can pass.
    let afterHooks = checked && requiresStableSource ? await this.captureEvidenceInputs(spec, signal) : undefined;
    const wholeSourceCurrent = !!(evidenceCurrent && afterHooks?.source.complete && JSON.stringify(checked) === JSON.stringify(afterHooks));
    if (outcome === "passed" && signal.aborted) {
      outcome = "stopped";
      verification = null;
      reason = "The run was stopped.";
    } else if (outcome === "passed" && requiresStableSource && !wholeSourceCurrent) {
      outcome = "blocked";
      verification = "failed";
      reason = afterHooks?.source.complete
        ? "Source changed after verification. Rerun the task against the current files."
        : "The source snapshot was incomplete before task completion. Rerun the task when the checked files are available.";
    }
    if (outcome === "passed" && gitToken !== null) {
      try {
        const current = async (committedRevision?: string) => {
          const fresh = this.#options.specs.locate(spec.ref);
          if (!fresh.ok || JSON.stringify(fresh.value.state.git) !== JSON.stringify(spec.state.git)) return false;
          if (!requiresStableSource) return true;
          if (!checked?.source.complete) return false;
          const actual = await this.captureEvidenceInputs(spec, signal);
          if (!committedRevision) return JSON.stringify(checked) === JSON.stringify(actual);
          if (actual.source.revision !== committedRevision || !actual.source.complete || JSON.stringify(checked) !== JSON.stringify({ ...actual, source: { ...actual.source, revision: checked.source.revision } })) return false;
          // The Git service proved the exact task blobs and parent; only revision changed.
          checked = actual; afterHooks = actual;
          return true;
        };
        await this.#options.git!.commit({ token: gitToken, task: { id: taskId, title: task.title, requirements }, files: changedFiles, sessionId, current }, signal);
      }
      catch (error) { outcome = signal.aborted ? "stopped" : "blocked"; reason = error instanceof Error ? error.message : "Verified task commit failed."; }
    }
    this.#suspend(signal);
    // A failed or unverifiable task needs the user.
    let attentionId: AttentionId | null = null;
    if (outcome === "failed" || outcome === "blocked") {
      const why = reason ?? "The task didn't pass.";
      const summary = outcome === "failed" ? `Task ${taskId} of ${spec.ref.id} failed verification after ${attempts.length} of ${maxAttempts} attempts.` : `Task ${taskId} of ${spec.ref.id} couldn't be verified: ${why}`;
      const raised = this.#options.host.turns.raiseAttention({
        kind: "task",
        sessionId,
        turnId: turns.at(-1) ?? null,
        source: `${spec.ref.root}/${spec.ref.id}#${taskId}@${startedAt}`,
        summary: clip(summary, 2000),
        detail: { spec: spec.ref.id, root: spec.ref.root, task: taskId, title: clip(task.title, 500), outcome, attempts: attempts.length, maxAttempts, reason: clip(why, 2000), failedChecks: [...new Set(failedChecks)] },
      });
      if (raised.ok) {
        attentionId = raised.value.id;
        this.#watchCard(spec, taskId, raised.value.id, sessionId, input.request);
      } else {
        this.#options.log?.("a task's attention card couldn't be raised", { spec: spec.rel, task: taskId, error: raised.error.message });
      }
    }

    const receipt = finish({ outcome, attempts, verification, changedFiles, hooks: { pre, post }, reason, attentionId });
    if (checked && afterHooks && this.#options.evidenceStore) {
      const source = { ...checked.source, complete: evidenceCurrent && afterHooks.source.complete && JSON.stringify(checked) === JSON.stringify(afterHooks) };
      const receiptKey = receiptEvidenceKey(receipt);
      const commands = attempts.at(-1)?.checks.map(keptCheck) ?? [];
      try {
        const test = commands.find(check => check.name === "test" && check.exitCode !== null);
        const tasksApproval = checked.approvedInputs.tasks;
        const requirementsApproval = checked.approvedInputs.requirements;
        const requirementsCurrent = checked.checkedInputs.requirements === undefined
          ? spec.state.workflow === "quick"
          : requirementsApproval === checked.checkedInputs.requirements;
        let claims: VerificationEvidence["claims"] = [];
        if (test && source.complete && tasksApproval && requirementsCurrent) {
          const criteria = [...taskTestMappings(read.document, task)]
            .filter(([criterion, mappedCommands]) => requirements.includes(criterion) && mappedCommands.has(test.command))
            .map(([criterion]) => criterion);
          if (criteria.length > 0) {
            // The mapping must exist in both the approved document and the checked inputs.
            const approved = this.#options.specs.approvedTaskText?.(tasksApproval);
            const text = withoutTaskStatuses(serializeTasks(read.document));
            if (approved !== undefined && withoutTaskStatuses(approved) === text && documentHash(text) === checked.checkedInputs.tasks) {
              claims = criteria.slice(0, 1000).map(criterion => ({ criterion, check: "test" }));
            }
          }
        }
        this.#options.evidenceStore.put({ version: 1, id: receiptKey, receiptKey, approvedInputs: checked.approvedInputs, checkedInputs: checked.checkedInputs, source, platform: { os: process.platform, arch: process.arch, node: process.version }, at: receipt.at, outcome: receipt.outcome, commands, claims });
      } catch (error) {
        this.#options.log?.("task verification evidence could not be archived", { spec: spec.rel, task: taskId, error: error instanceof Error ? error.message : String(error) });
      }
    }
    const receiptError = this.#saveReceipt(spec, receipt);
    if (receiptError === null && outcome === "passed") {
      this.#setStatus(tasksFile, taskId, "completed");
      const verifiedTurn = attempts.at(-1)?.turnId;
      if (verifiedTurn) this.#options.routing?.verified({ sessionId, turnId: verifiedTurn, passed: true });
    } else this.#setStatus(tasksFile, taskId, previous);
    return { ok: true, value: { receipt, receiptError } };
  }

  /** Capture the inputs at the verification boundary, never reconstruct them for an old run. */
  private async captureEvidenceInputs(spec: SpecLocation, signal: AbortSignal): Promise<{ source: SourceIdentity; approvedInputs: Record<string, string | null>; checkedInputs: Record<string, string> }> {
    const approvedInputs: Record<string, string | null> = {};
    if (!this.#options.sourceIdentity) return { source: emptySourceIdentity(), approvedInputs, checkedInputs: {} };
    const current = this.#options.specs.locate(spec.ref);
    const approvals = current.ok ? current.value.state.approvals : spec.state.approvals;
    for (const [name, approval] of Object.entries(approvals).sort(([a], [b]) => a.localeCompare(b))) approvedInputs[name] = approval?.sha256 ?? null;
    let source = emptySourceIdentity();
    let checkedInputs: Record<string, string> = {};
    try {
      source = await this.#options.sourceIdentity?.capture(signal) ?? source;
      checkedInputs = normalizedCheckedInputs(spec.dir, this.#options.readAccess ?? (() => ({ allowed: false })));
      if (!current.ok) source = { ...source, complete: false };
    } catch { source = { ...source, complete: false }; }
    return { source, approvedInputs, checkedInputs };
  }

  /** Wait for a turn; on abort, stop it and wait (briefly) for it to end, so the session is free. */
  async #whenEnded(turnId: TurnId, signal: AbortSignal): Promise<Turn | undefined> {
    const ended = await this.#options.host.whenEnded(turnId, signal);
    if (ended) return ended;
    this.#suspend(signal);
    this.#options.host.abort(turnId);
    await this.#options.host.whenEnded(turnId, AbortSignal.timeout(10_000));
    return undefined;
  }

  /** The files the run's turns edited, workspace-relative. */
  #changedFiles(turns: readonly TurnId[]): string[] {
    const files = new Set<string>();
    for (const turnId of turns) {
      for (const file of this.#options.host.editedFiles(turnId)) {
        const absolute = path.resolve(this.#options.workspace, file);
        const relative = relativeInside(this.#options.workspace, absolute);
        files.add(toSlash(relative !== undefined && relative !== "" ? relative : file));
      }
    }
    return [...files].sort();
  }

  #context(spec: SpecLocation, document: TasksDocument, task: Task) {
    const readDoc = (name: string): string | null => {
      try {
        return readFileSync(path.join(spec.dir, name), "utf8");
      } catch {
        return null;
      }
    };
    const text = taskLines(document, task).map((line) => line.text).join("\n");
    const files = namedPaths(text).flatMap((named): NamedFile[] => this.#namedFile(spec, named));
    const touched = [...new Set(Object.values(spec.state.runs ?? {}).flatMap((runs) => runs.filter((run) => run.outcome === "passed").flatMap((run) => run.changedFiles ?? [])))].sort();
    const absolute = files.map((file) => path.join(this.#options.workspace, file.path));
    const steering = (this.#options.steering?.({ prompt: text, files: absolute }) ?? []).map((section) => ({ label: section.label, tokens: this.#options.estimate(section.text) }));
    // A Quick Spec has one combined document: its requirements and design are sections of tasks.md.
    const sources = spec.state.workflow === "quick" ? quickSpecSections(serializeTasks(document)) : { requirements: readDoc("requirements.md"), design: readDoc("design.md") };
    return taskContext({ folder: spec.rel, workflow: spec.state.workflow, tasks: document, task, requirements: sources.requirements, design: sources.design, files, touchedFiles: touched, steering, budgetTokens: this.#options.budgetTokens ?? DEFAULT_TASK_CONTEXT_TOKENS, estimate: this.#options.estimate });
  }

  /** A path the task names, resolved in the workspace (then in the spec folder); none when it isn't a file there. */
  #namedFile(spec: SpecLocation, named: string): NamedFile[] {
    for (const base of [this.#options.workspace, spec.dir]) {
      const absolute = path.resolve(base, named);
      const relative = relativeInside(this.#options.workspace, absolute);
      if (relative === undefined || relative === "" || !existsSync(absolute)) continue;
      let size: number;
      try {
        const stat = statSync(absolute);
        if (!stat.isFile()) continue;
        size = stat.size;
      } catch {
        continue;
      }
      const shown = toSlash(relative);
      // The spec's own documents are in the context already.
      if (path.dirname(absolute) === spec.dir && /\.(md|json)$/.test(absolute)) return [];
      const access = this.#options.readAccess?.(absolute) ?? { allowed: false as const, reason: "no read policy to check it against" };
      if (!access.allowed) return [{ path: shown, text: null, why: access.reason }];
      // At most 4 bytes a character: anything larger can't fit a reference.
      if (size > MAX_REFERENCE_CHARS * 4) return [{ path: shown, text: null, why: "too large to attach" }];
      try {
        return [{ path: shown, text: readFileSync(absolute, "utf8") }];
      } catch (error) {
        return [{ path: shown, text: null, why: error instanceof Error ? error.message : String(error) }];
      }
    }
    return [];
  }

  /** Set a task's status and roll its parents up. Failures are logged: the receipt has the outcome. */
  #setStatus(file: string, taskId: string, status: TaskStatus): void {
    const written = writeTaskStatus({ file, task: { id: taskId }, status });
    if (!written.ok) {
      this.#options.log?.("a task's status couldn't be written", { file, task: taskId, status, error: written.message });
      return;
    }
    this.#rollUp(file, taskId);
  }

  /**
   * Each parent of the task: completed when every required sub-task is (every sub-task, when
   * none is required), in progress when any has started, else not started.
   */
  #rollUp(file: string, taskId: string): void {
    for (;;) {
      const read = readTasksFile(file);
      if (!read.ok) return;
      const parents = taskParents(read.document);
      const task = findTask(read.document, { id: taskId });
      const parent = task ? parents.get(task) : undefined;
      if (!parent || parent.id === undefined) return;
      const required = parent.children.filter((child) => !child.optional);
      const counted = required.length > 0 ? required : parent.children;
      const status: TaskStatus = counted.every((child) => child.status === "completed") ? "completed" : parent.children.some((child) => child.status === "completed" || child.status === "in_progress") ? "in_progress" : "not_started";
      if (parent.status !== status) {
        const written = writeTaskStatus({ file, task: { line: parent.line }, status, expected: parent.status });
        if (!written.ok) {
          this.#options.log?.("a parent task's status couldn't be rolled up", { file, task: parent.id, error: written.message });
          return;
        }
      }
      taskId = parent.id;
    }
  }

  /** Append the receipt to spec.json's `runs`. Null when saved, else why not. */
  #saveReceipt(spec: SpecLocation, receipt: TaskReceipt): string | null {
    const run = runOf(receipt);
    const written = updateSpecState({ file: path.join(spec.dir, "spec.json"), update: (state) => ({ ...state, runs: { ...state.runs, [receipt.task]: [...(state.runs?.[receipt.task] ?? []), run].slice(-RUNS_KEPT) } }) });
    if (written.ok) return null;
    this.#options.log?.("a task's receipt couldn't be saved", { spec: spec.rel, task: receipt.task, error: written.message });
    return written.message;
  }

  /** "Run the task again" on a task card runs it again in the same session, with fresh attempts. */
  #watchCard(spec: SpecLocation, taskId: string, id: AttentionId, sessionId: SessionId, request: RunRequest): void {
    const watch = (async () => {
      const card = await this.#options.host.turns.whenResolved(id, this.#abort.signal);
      if (card?.status !== "answered" || card.answer?.optionId !== "retry") return;
      // The run that raised it ends first.
      while (this.#running.has(keyOf(spec)) && !this.#abort.signal.aborted) await new Promise((resolve) => setTimeout(resolve, 10));
      if (this.#abort.signal.aborted) return;
      if (request.operationKey) {
        const receipts = this.receipts(spec.ref, taskId);
        if (!receipts.ok || receipts.value.at(-1)?.attentionId !== id) return;
      }
      const { signal: _signal, ...rest } = request;
      const rerun = await this.#run(spec.ref, "task", rest, taskId, sessionId);
      if (!rerun.ok) this.#options.log?.("a task couldn't run again from its card", { spec: spec.rel, task: taskId, error: rerun.error.message });
    })();
    void this.#track(watch);
  }
}

const keyOf = (spec: SpecLocation): string => spec.key;
/** `Omit` over each member of a union. */
type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

/** The tests linked to the task: test files it changed or names, as one `testFilter` pattern; null runs the whole `test`. */
export function linkedTests(files: readonly string[]): string | null {
  const tests = [...new Set(files.filter((file) => TEST_FILE.test(file)))].sort();
  if (tests.length === 0) return null;
  const pattern = tests.join(" ");
  return isSafeTestPattern(pattern) ? pattern : null;
}

const keptCheck = (check: TaskCheck): TaskCheck => ({ ...check, output: check.status === "passed" ? "" : check.output.slice(-KEPT_OUTPUT_CHARS) });

/** A receipt as spec.json keeps it (`runs[task]`). */
export function runOf(receipt: TaskReceipt): TaskRun {
  return {
    ...(receipt.operationKey ? { operationKey: receipt.operationKey } : {}),
    sessionId: receipt.sessionId,
    executor: receipt.executor.startsWith("external:") ? `external:${receipt.executor.slice(9)}` : "mermaide",
    ...(receipt.model === null ? {} : { model: receipt.model }),
    ...(receipt.role === null ? {} : { role: receipt.role }),
    attempts: receipt.attempts,
    ...(receipt.verification === null ? {} : { verification: receipt.verification }),
    title: receipt.title,
    outcome: receipt.outcome,
    modelSource: receipt.modelSource,
    maxAttempts: receipt.maxAttempts,
    attemptResults: receipt.attemptResults.map((attempt) => ({ ...attempt, checks: attempt.checks.map(keptCheck) })),
    changedFiles: [...receipt.changedFiles],
    hooks: receipt.hooks,
    reason: receipt.reason,
    attentionId: receipt.attentionId,
    startedAt: receipt.startedAt,
    durationMs: receipt.durationMs,
    at: receipt.at,
  };
}

/** A spec.json run as a receipt, or undefined when it doesn't make one. Runs written before the receipt fields (or by another executor) get defaults. */
export function receiptOf(input: { readonly spec: string; readonly root: SpecLocation["ref"]["root"]; readonly task: string; readonly run: TaskRun }): TaskReceipt | undefined {
  const { run } = input;
  const parsed = TaskReceiptSchema.safeParse({
    ...(run.operationKey ? { operationKey: run.operationKey } : {}),
    spec: input.spec,
    root: input.root,
    task: input.task,
    title: run.title ?? "",
    executor: run.executor,
    outcome: run.outcome ?? (run.verification === "failed" ? "failed" : "passed"),
    sessionId: run.sessionId,
    model: run.model ?? null,
    role: run.role ?? null,
    modelSource: run.modelSource ?? (run.model ? "request" : "none"),
    attempts: run.attempts,
    maxAttempts: run.maxAttempts ?? Math.max(1, run.attempts),
    attemptResults: run.attemptResults ?? [],
    verification: run.verification ?? null,
    changedFiles: run.changedFiles ?? [],
    hooks: run.hooks ?? { pre: { decision: "run", reason: null, hooks: [] }, post: null },
    reason: run.reason ?? null,
    attentionId: run.attentionId ?? null,
    startedAt: run.startedAt ?? run.at,
    at: run.at,
    durationMs: run.durationMs ?? 0,
  });
  return parsed.success ? parsed.data : undefined;
}
