import { createDecisionOperation, redactDecisionSource, type DecisionAdvisor } from "../decisions/advice.ts";
import type { DecisionApplication, DecisionResult } from "../decisions/types.ts";
import { createHash, randomUUID } from "node:crypto";
import { isAbsolute, join } from "node:path";
import {
  AuditAction,
  type AuditInput,
  AttentionEvent,
  AttentionQuery,
  CreateTurnRequest,
  err,
  HistoryMessage,
  ok,
  ReviewDecisionRequest,
  SteerRequest,
  TurnStop,
  type ApprovalId,
  type Attention,
  type AttentionAnswer,
  type AttentionId,
  type ReviewDecision,
  type ContentPart,
  type ReasoningEffort,
  type Result,
  type Session,
  type SessionId,
  type Steer,
  type ToolCallStatus,
  type Turn,
  type TurnId,
  type TurnState,
  type TurnWorkSummary,
  type PromptContext,
} from "@mermaide/protocol";
import { extractUntrustedContext, Redactor, wrapUntrusted, type UntrustedContextData } from "@mermaide/policy";
import { AuditUnavailable, JobFenceError, type JobStore, type JobLease, StoreError, type SessionStore, type SteerRecord, type ToolCallRecord, type TurnRecord, type TurnStore } from "@mermaide/storage";
import { attentionSource, detachedPermissionCard, parseAnswer, permissionCard, QuestionArgs, questionCard, questionResult, raisedCard, reviewCard, sameAnswer, type AskPermission, type CardDraft, type RaiseAttention, type ReviewGate } from "../attention.ts";
import type { ModelRoutingPort } from "../router.ts";
import type { PermissionReviewContext, ToolPermissionReviewer } from "../permission-reviewer.ts";
import { admittedJobAgent, restoreJobAgent } from "../job-agent.ts";
import type { EngineError } from "../errors.ts";
import type { EventBus, NoticeKind } from "../events.ts";
import type { IdSource } from "../ids.ts";
import { Semaphore } from "./concurrency.ts";
import { CRASH_REPAIR_CONTENT, isEmptyReceipt, receiptMessage, repairToolCallPairs } from "./history-repair.ts";
import type { ModelClient, ModelRequest, ToolSpec } from "./model.ts";
import {
  CONTEXT_WINDOW_OVERFLOW_NO_RECOVERY_MESSAGE,
  CONTEXT_WINDOW_OVERFLOW_NOTHING_TO_COMPACT_MESSAGE,
  CONTEXT_WINDOW_OVERFLOW_RECOVERY_FAILED_MESSAGE,
  MAX_TOKENS_INCOMPLETE_TURN_MESSAGE,
  MAX_TOKENS_RECOVERY_LIMIT,
  MAX_TOKENS_RECOVERY_NUDGE,
  isTransientProviderError,
  overflowMessage,
  withProviderErrorRetry,
} from "./recovery-ladder.ts";
import { agentAllows, AgentRegistry, BUILTIN_AGENTS, writeScopeDenial, type AgentDefinition } from "../agents.ts";
import { DEFAULT_LOOP_GUARDS, LOOP_CHECK_STEP, LOOP_CONFIRM_STEP, stopMessage, TurnLoopGuard, warningNotice, warningText, type GuardVerdict, type LoopCheckModel, type LoopFinding, type LoopGuardConfig } from "../goal/loop-guard.ts";
import { cleanTitle, titleFromPrompt } from "../titles.ts";
import { canTransition, holdsSession, isSettled, sessionStatusFor } from "./states.ts";
import { DEFAULT_STREAM_TIMEOUTS, streamModelStep, type ReasoningBlock, type StepResult, type StreamTimeouts } from "./stream.ts";
import { interruptMarker, ToolCallRuntime } from "./tool-runtime.ts";
import { CHECKPOINT_FAILED, type HunkOutcome, type ReviewHost, type TurnCheckpoints } from "../review/changes.ts";
import { allowAll, effectOf, isSafeToRerun, outcomeOf, type OutputRedactor, type PolicyOutcome, type Tool, type ToolAction, type ToolPolicy, type ToolSource } from "./tools.ts";
import { excludedOutput, hookBlockedPrompt, hookBlockedStop, hookDeniedOutput, hookReminder, mergeCauses, NO_HOOK_CAUSE, noExclusions, noHooks, type ExclusionCheck, type HookCause, type HookInjection, type PostToolUseResult, type PreToolUseVerdict, type PromptVerdict, type StopVerdict, type ToolHooks } from "./pipeline.ts";
import { PromptBuilder, promptContext, type AssembledPrompt, type PromptInput } from "../prompt/builder.ts";
import type { WriteAllowances } from "../setup/allowances.ts";
import { captureCompactionState, compactConversation, currentCompactionHistory, estimateRequestTokens, shouldCompact, type CompactionOptions, type ModelContextLimits } from "../compaction.ts";
import { type TodoStore } from "@mermaide/storage";

export interface TurnLimits {
  /** Turns a session may hold at once (the running one plus those queued behind it). */
  readonly maxQueuedTurnsPerSession: number;
  /** Sessions with a turn running at the same time, per Core. */
  readonly maxConcurrentSessions: number;
  /** Tool calls that start an OS process, running at the same time, per Core. */
  readonly maxToolProcesses: number;
  /** Model calls per turn before it fails. */
  readonly maxSteps: number;
}

export const DEFAULT_TURN_LIMITS: TurnLimits = { maxQueuedTurnsPerSession: 16, maxConcurrentSessions: 4, maxToolProcesses: 8, maxSteps: 200 };

export const RESTART_INTERRUPT_REASON = "Interrupted by process restart";
export const USER_ABORT_REASON = "Aborted by user";
/** Transition reasons that record how a Supervised review ended (R2.3). */
export const REVIEW_APPROVED_REASON = "review: changes approved";
export const REVIEW_REJECTED_REASON = "review: changes rejected";
export const REVIEW_IMPLICIT_REASON = "review: changes accepted by the next message";
/** A Supervised review decided hunk by hunk, with some hunks rejected; the files follow the colon. */
export const REVIEW_PARTIAL_REASON = "review: some changes rejected";
/** Told to the model at the start of the turn after the user rejected its changes. */
export const REJECTED_CHANGES_NOTE = "Note from Mermaide: the user rejected the file changes from your previous turn, and they were undone. The files are back as they were before that turn.";
/** Told to the model after the user rejected some of its changes, hunk by hunk. */
export const partialRejectNote = (files: string): string =>
  `Note from Mermaide: the user reviewed the file changes from your previous turn and rejected some of them, which were undone, in: ${files}. Read those files again before you change them.`;
/** Result text for a call a tool-cycle warning kept from running (R2.7). */
export const LOOP_CALL_NOT_RUN = "Not run: this call repeats a loop of identical calls. See the note after the results.";
/** Result text for a call that was running when its turn stopped without a saved result. */
export const CUT_OFF_CONTENT = "Tool call was cut off before its result was saved; it may have partly run.";
const ADVISORY_LOOP_WARNING = "Advisory loop warning: inspect your recent tool calls, change approach, or answer the user. All runtime limits still apply.";
const STORE_FAILURE_ACTION = "Free disk space or fix the data directory. The Core retries on its own, and the turn continues from its last saved step.";
/** Backoff for retrying turns stalled by a storage failure. */
/** The tools by name and their specs, built from the static tools and one list from the tool source. */
interface ToolSet {
  readonly from: readonly Tool[] | undefined;
  readonly map: ReadonlyMap<string, Tool>;
  readonly specs: readonly ToolSpec[];
}

const STALL_RETRY_FIRST_MS = 5_000;
const STALL_RETRY_MAX_MS = 5 * 60_000;

/** Thrown inside a transaction to roll it back and report a conflict. */
class ConflictSignal extends Error {
  override readonly name = "ConflictSignal";
}

/** Why a turn's AbortController fired. Only a user abort writes `interrupted`; the others leave state for recovery. */
export class TurnAbort extends Error {
  override readonly name = "TurnAbort";
  readonly by: "user" | "shutdown" | "store";
  constructor(by: "user" | "shutdown" | "store") {
    super(`Turn aborted (${by})`);
    this.by = by;
  }
}

const isUserAbort = (signal: AbortSignal): boolean => signal.reason instanceof TurnAbort && signal.reason.by === "user";

export interface RecoveryReport {
  /** Turns that continue on their own (they were queued, preparing, calling the model, or running safe tools). */
  readonly resumed: readonly TurnId[];
  /** Turns stopped at `interrupted` because a side-effecting tool call may have run. They wait for the user. */
  readonly interrupted: readonly TurnId[];
}

/** The pipeline's decision for a call, marked when the exclusion check or the agent's write scope made it. */
type ScopedOutcome = PolicyOutcome & { readonly excluded?: true; readonly outOfScope?: true };

export interface TurnEngineDeps {
  readonly audit?: (input: AuditInput) => void;
  readonly jobs?: JobStore;
  /** Invocation-owned policy and budgets cannot be reconstructed by a later Core. */
  readonly jobRecovery?: boolean;
  readonly sessions: SessionStore;
  readonly turns: TurnStore;
  readonly events: EventBus;
  readonly clock: () => number;
  readonly ids: IdSource;
  readonly model?: ModelClient;
  readonly routing?: ModelRoutingPort;
  readonly decisions?: DecisionAdvisor;
  readonly tools?: readonly Tool[];
  /**
   * Tools that come and go while the Core runs (MCP servers' tools, task 4.7). Read at each model
   * call and tool step; a static tool of the same name wins.
   */
  readonly toolSource?: ToolSource;
  readonly policy?: ToolPolicy;
  readonly permissionReviewer?: ToolPermissionReviewer;
  /**
   * Replaces secrets in tool output before it's saved to history or sent to a model (R10.5).
   * Defaults to gitleaks' rules plus the entropy check; the Core passes the one that also knows
   * the values it substituted for `$env:` references.
   */
  readonly redactor?: OutputRedactor;
  readonly limits?: Partial<TurnLimits>;
  readonly timeouts?: Partial<StreamTimeouts>;
  /** Compacts a session's history after a context-window overflow. Returns false when there was nothing to compact. */
  readonly compact?: (sessionId: SessionId, signal: AbortSignal) => Promise<boolean>;
  readonly compaction?: CompactionOptions;
  readonly contextBudget?: (model: string | null) => ModelContextLimits;
  readonly todos?: TodoStore;
  readonly captureToolOutput?: (input: { sessionId: SessionId; callId: string; output: string; sourcePaths?: readonly string[]; provenanceComplete?: boolean; admissionIdentity?: { identity: string; complete: boolean } }) => Promise<{ output: string; outputId?: string }>;
  readonly toolOutputAdmission?: () => { identity: string; complete: boolean };
  /** Replaces the retry backoff in tests. */
  readonly delay?: (ms: number, signal: AbortSignal) => Promise<void>;
  /** First delay before retrying turns stalled by a storage failure (default 5 s, doubling to 5 min). */
  readonly stallRetryMs?: number;
  /** The agents turns can run as (the built-ins by default). */
  readonly agents?: AgentRegistry;
  /** Check a model and effort choice against the catalog. Returns why it's refused, or null. */
  readonly checkModel?: ModelCheck;
  /** Write a session's title from its first prompt (the `cheap` role). Null when it can't. */
  readonly titler?: Titler;
  /** Undoes a Supervised turn's changes when they're rejected (task 3.5). Without it, reviews offer only Approve. */
  readonly review?: ReviewGate;
  /** Checkpoints each turn before its first edit (R11.1); a turn whose checkpoint fails doesn't edit. */
  readonly checkpoints?: TurnCheckpoints;
  /** The loop guards' thresholds (R2.7). Every guard is on by default. */
  readonly loopGuards?: Partial<LoopGuardConfig>;
  /** Runs the periodic loop check's model calls. Without it, the model check is off. */
  readonly loopCheck?: LoopCheckModel;
  /** The pipeline's exclusion step (R38, task 4.8). Nothing is excluded by default. */
  readonly exclusion?: ExclusionCheck;
  /** The pipeline's PreToolUse and PostToolUse steps (R5, task 4.5). No hooks by default. */
  readonly hooks?: ToolHooks;
  /** Told how long each model step took and how much of it was the provider's (R41.4). Must not throw. */
  readonly onModelStep?: (timing: ModelStepTiming) => void;
  /**
   * Builds every model call's system prompt in cache-stable order (R4, R17.6). The default has the
   * agent's prompt and the rules only; the Core adds the steering engine.
   */
  readonly prompt?: PromptBuilder;
  /** Session-scoped allowances that settle a policy ask without a card (project setup's drafts, R4.6). */
  readonly allowances?: WriteAllowances;
}

/** How many sessions' last prompt the engine keeps for `getPromptContext`. */
const PROMPT_CONTEXTS_KEPT = 256;
/** At most this many files in a turn's file set, the most recent ones. */
const FILE_SET_LIMIT = 500;

/**
 * One model step's wall time, split into the provider's part and Mermaide's (R41.4,
 * design: `mermaide_overhead_ms`). The provider's part runs from handing the request to the
 * model client until its stream ends, retry waits included; the rest (loading and repairing
 * history, building the request, the loop guards, the policy decisions, and saving the step)
 * is overhead. Hooks don't run inside a model step, so they're never counted. Steps that were
 * aborted or went into overflow recovery (which compacts with more model calls) aren't reported.
 */
export interface ModelStepTiming {
  readonly sessionId: SessionId;
  readonly turnId: TurnId;
  readonly step: number;
  readonly totalMs: number;
  readonly providerMs: number;
  readonly overheadMs: number;
}

export type ModelCheck = (selection: { readonly model: string | null; readonly effort: ReasoningEffort | null; readonly images?: boolean }) => string | null;
export type Titler = (input: { readonly sessionId: SessionId; readonly turnId: TurnId; readonly prompt: string; readonly model: string | null; readonly signal: AbortSignal }) => Promise<string | null>;

interface Active {
  readonly controller: AbortController;
  readonly sessionId: SessionId;
  /** A subagent's turn (outside the session cap). */
  readonly child: boolean;
  done: Promise<void>;
}

interface StepCounters {
  maxTokensRecoveries: number;
  overflowRecoveryAttempted: boolean;
}

/** Filled in by #modelStep for `onModelStep`. */
interface StepClock {
  readonly began: number;
  providerMs: number | null;
  skip: boolean;
}

type StepOutcome = "continue" | "stop";

interface CommitOptions {
  readonly reason?: string;
  readonly step?: number;
  readonly error?: string | null;
  readonly endedAt?: string | null;
  /** Why the Core stopped the turn on its own (a loop guard). */
  readonly stop?: TurnStop;
  /** More writes that must land in the same transaction as the transition. */
  readonly with?: () => void;
}

const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex");

/** The transition reason of a step that carries loop warnings. */
const warnedReason = (findings: readonly LoopFinding[]): string => `loop guard: warned (${[...new Set(findings.map((finding) => finding.guard))].join(", ")})`;

const FINAL_CALL_STATUSES: ReadonlySet<ToolCallStatus> = new Set(["completed", "failed", "aborted", "denied", "interrupted"]);

/** One tool step's pass through the pipeline's per-call steps (`#admit`, `#settleCall`). */
interface StepPass {
  readonly byId: ReadonlyMap<string, ToolCallRecord>;
  /** The step's checkpoint, saved once, before its first edit runs. */
  checkpoint: Promise<Result<void, EngineError>> | undefined;
  /** Why the checkpoint failed, once it has: no later call of the step runs. */
  blocked: string | null;
  /** What PreToolUse hooks said (exit 0 stdout), by call, for the model with the result. */
  readonly contexts: Map<string, HookInjection>;
  /** The hooks whose output reached the model through this step's results. */
  readonly causes: HookCause[];
}

/** Tool-call statuses that keep a step waiting for the user. */
const WAITING_CALL_STATUSES: ReadonlySet<ToolCallStatus> = new Set(["awaiting_approval", "awaiting_answer"]);

/** Turn states a steering message can still reach the model from. */
const STEERABLE: ReadonlySet<TurnState> = new Set(["queued", "preparing", "calling_model", "running_tools", "awaiting_user"]);

export const toSteer = (record: SteerRecord): Steer => ({
  id: record.id,
  sessionId: record.sessionId,
  turnId: record.turnId,
  text: record.text,
  status: record.status,
  step: record.step,
  createdAt: record.createdAt,
  updatedAt: record.updatedAt,
});

/** Decoded size of base64 data, without decoding it. */
export const base64Bytes = (data: string): number => Math.max(0, Math.floor((data.length * 3) / 4) - (data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0));

/**
 * Runs turns: the state machine, write-ahead persistence, the scheduler, and crash recovery
 * (design: "Turn state machine and crash safety").
 *
 * Invariants:
 * - Every transition is committed, with the writes it depends on, before the work it starts.
 * - A tool call is marked `running` before it starts, and its result is saved before the next model call.
 * - A side-effect call that may have run is never run again without the user.
 * - One turn per session runs at a time, in order. At most `maxConcurrentSessions` run at once.
 */
export class TurnEngine {
  readonly #audit: TurnEngineDeps["audit"];
  readonly #sessions: SessionStore;
  readonly #turns: TurnStore;
  readonly #events: EventBus;
  readonly #clock: () => number;
  readonly #ids: IdSource;
  readonly #model: ModelClient | undefined;
  readonly #staticTools: readonly Tool[];
  readonly #toolSource: ToolSource | undefined;
  /** The tool set last built, and the dynamic list it was built from (rebuilt when the source hands out a new list). */
  #toolSet: ToolSet | undefined;
  readonly #policy: ToolPolicy;
  readonly #permissionReviewer: ToolPermissionReviewer | undefined;
  readonly #decisions: DecisionAdvisor | undefined;
  readonly #riskChecked = new Map<TurnId, Set<string>>();
  readonly #riskAsks = new Map<TurnId, Set<string>>();
  readonly #loopAdvised = new Set<TurnId>();
  readonly #observations = new Set<Promise<void>>();
  readonly #redactor: OutputRedactor;
  readonly #limits: TurnLimits;
  readonly #timeouts: StreamTimeouts;
  readonly #compact: ((sessionId: SessionId, signal: AbortSignal) => Promise<boolean>) | undefined;
  readonly #compaction: CompactionOptions | undefined;
  readonly #contextBudget: TurnEngineDeps["contextBudget"];
  readonly #routing: ModelRoutingPort | undefined;
  readonly #todos: TodoStore | undefined;
  readonly #captureToolOutput: TurnEngineDeps["captureToolOutput"];
  readonly #toolOutputAdmission: TurnEngineDeps["toolOutputAdmission"];
  readonly #delay: ((ms: number, signal: AbortSignal) => Promise<void>) | undefined;
  readonly #processSlots: Semaphore;
  readonly #jobs: JobStore | undefined;
  readonly #jobRecovery: boolean;
  readonly #jobOwner = randomUUID();
  readonly #jobLeases = new Map<TurnId, JobLease>();
  #jobTimer: ReturnType<typeof setInterval> | undefined;
  readonly #active = new Map<TurnId, Active>();
  readonly #agentDefinitions = new Map<TurnId, AgentDefinition>();
  readonly #toolAdmissions = new Map<TurnId, Map<string, { tool: Tool; identity: unknown; outcome: ScopedOutcome }>>();
  /** Turns waiting for a slot, oldest first. The database is the source of truth; this is only the run order. */
  readonly #ready: TurnId[] = [];
  /** Turns whose drive stopped on a storage failure. `recover()` picks them up; a backoff timer retries it. */
  readonly #stalled = new Set<TurnId>();
  /** Aborts asked for while a turn was stopping for another reason; honoured when it's recovered. */
  readonly #abortRequested = new Set<TurnId>();
  #stallTimer: NodeJS.Timeout | undefined;
  readonly #stallRetryFirstMs: number;
  #stallDelayMs: number;
  #closing = false;
  #dataMaintenance = false;
  /** Session status changes made in the current transaction, emitted once it commits. */
  readonly #pendingSessionStatus = new Map<SessionId, Session["status"]>();
  /** Steering results decided in the current transaction, emitted once it commits. */
  readonly #pendingSteerEvents: SteerRecord[] = [];
  readonly agents: AgentRegistry;
  readonly #checkModel: ModelCheck | undefined;
  readonly #titler: Titler | undefined;
  readonly #titling = new Set<Promise<void>>();
  readonly #titleAbort = new AbortController();
  readonly #reviewGate: ReviewGate | undefined;
  readonly #checkpoints: TurnCheckpoints | undefined;
  /** Attention cards raised or resolved in the current transaction, emitted once it commits. */
  readonly #pendingAttentionEvents: Attention[] = [];
  /** Turns whose rejected changes are being undone; a second decision waits for the first. */
  readonly #reviewing = new Set<TurnId>();
  readonly #loopGuards: LoopGuardConfig;
  readonly #loopCheck: LoopCheckModel | undefined;
  readonly #onModelStep: ((timing: ModelStepTiming) => void) | undefined;
  /** The loop guards of each turn that hasn't ended, in memory: a restart starts them over. */
  readonly #guards = new Map<TurnId, TurnLoopGuard>();
  /** The policy's reason and "Always allow" rules for calls waiting on approval, until their card is raised. */
  readonly #asked = new Map<string, PolicyOutcome & { readonly hook?: string }>();
  /** What caused each turn's current model step: the hooks whose output its input carried (R5.6). In memory. */
  readonly #stepCauses = new Map<TurnId, { readonly step: number; readonly cause: HookCause }>();
  readonly #exclusion: ExclusionCheck;
  readonly #hooks: ToolHooks;
  readonly #prompt: PromptBuilder;
  readonly #allowances: WriteAllowances | undefined;
  /** Each session's last built system prompt, in memory, for `getPromptContext` (R17.6). */
  readonly #promptContexts = new Map<SessionId, PromptContext>();
  readonly #manualCompactions = new Map<SessionId, { controller: AbortController; done: Promise<void> }>();

  constructor(deps: TurnEngineDeps) {
    this.#audit = deps.audit;
    this.#jobs = deps.jobs;
    this.#jobRecovery = deps.jobRecovery !== false;
    if (this.#jobs) { this.#jobTimer = setInterval(() => this.#tickJobs(), 3000); this.#jobTimer.unref(); }
    this.#prompt = deps.prompt ?? new PromptBuilder();
    this.#allowances = deps.allowances;
    this.#exclusion = deps.exclusion ?? noExclusions;
    this.#hooks = deps.hooks ?? noHooks;
    this.agents = deps.agents ?? new AgentRegistry();
    this.#checkModel = deps.checkModel;
    this.#titler = deps.titler;
    this.#reviewGate = deps.review;
    this.#checkpoints = deps.checkpoints;
    this.#loopGuards = { ...DEFAULT_LOOP_GUARDS, ...deps.loopGuards };
    this.#loopCheck = deps.loopCheck;
    this.#onModelStep = deps.onModelStep;
    this.#sessions = deps.sessions;
    this.#turns = deps.turns;
    this.#events = deps.events;
    this.#clock = deps.clock;
    this.#ids = deps.ids;
    this.#model = deps.model;
    this.#staticTools = deps.tools ?? [];
    this.#toolSource = deps.toolSource;
    this.#policy = deps.policy ?? allowAll;
    this.#permissionReviewer = deps.permissionReviewer;
    this.#decisions = deps.decisions;
    this.#redactor = deps.redactor ?? new Redactor();
    this.#limits = { ...DEFAULT_TURN_LIMITS, ...deps.limits };
    this.#timeouts = { ...DEFAULT_STREAM_TIMEOUTS, ...deps.timeouts };
    this.#compact = deps.compact;
    this.#compaction = deps.compaction;
    this.#contextBudget = deps.contextBudget;
    this.#routing = deps.routing;
    this.#todos = deps.todos;
    this.#captureToolOutput = deps.captureToolOutput;
    this.#toolOutputAdmission = deps.toolOutputAdmission;
    this.#delay = deps.delay;
    this.#processSlots = new Semaphore(this.#limits.maxToolProcesses);
    this.#stallRetryFirstMs = deps.stallRetryMs ?? STALL_RETRY_FIRST_MS;
    this.#stallDelayMs = this.#stallRetryFirstMs;
  }

  // ── Public API ────────────────────────────────────────────────────────────────

  get dataMaintenance(): boolean { return this.#dataMaintenance; }

  setDataMaintenance(active: boolean): Result<{ active: boolean }, EngineError> {
    return this.#guard(() => {
      if (active && (this.#closing || this.#active.size || this.#titling.size || this.#manualCompactions.size || this.#turns.listByStates(["queued", "preparing", "calling_model", "running_tools", "awaiting_user", "awaiting_review"]).length)) return err({ kind: "busy", message: "Finish or stop active turns and reviews before data maintenance" });
      this.#dataMaintenance = active;
      if (!active) this.#pump();
      return ok({ active });
    });
  }

  submit(sessionId: SessionId, input: unknown, inheritedPermissions?: AgentDefinition["permissionLayers"], inheritedToolTags?: readonly string[], deferred = false): Result<Turn, EngineError> {
    const parsed = CreateTurnRequest.safeParse(input ?? {});
    if (!parsed.success) {
      return err({ kind: "invalid_input", message: parsed.error.issues.map((issue) => `${issue.path.join(".") || "body"}: ${issue.message}`).join("; ") });
    }
    return this.#guard(() => {
      if (this.#closing || this.#dataMaintenance) return err({ kind: "unavailable", message: this.#dataMaintenance ? "The Core is paused for data maintenance" : "The Core is shutting down" });
      this.#audit?.({kind:"turn.state",phase:"intent",session:sessionId});
      const session = this.#sessions.get(sessionId);
      if (!session) return err({ kind: "not_found", message: `No session ${sessionId}` });
      if (!this.#model) return err({ kind: "unavailable", message: "No model provider is configured" });
      if (this.#manualCompactions.has(sessionId)) return err({ kind: "conflict", message: "This session is compacting. Send the message once that is done." });
      if (this.#checkpoints?.restoring(sessionId)) return err({ kind: "conflict", message: "This session's files are being restored. Send the message once that's done." });
      const { prompt, operationKey, references = [], images = [] } = parsed.data;
      const agent = parsed.data.agent ?? session.agent;
      const definition = this.agents.get(agent);
      if (!definition) return err({ kind: "invalid_input", message: `agent: no agent named ${agent}` });
      const model = (parsed.data.model === undefined ? session.model : parsed.data.model) ?? definition.model ?? null;
      const effort = parsed.data.effort === undefined ? session.effort : parsed.data.effort;
      const refused = this.#checkModel?.({ model, effort, images: images.length > 0 }) ?? null;
      if (refused) return err({ kind: "invalid_input", message: refused });
      // The IDE checks before collecting content; repeat admission for external clients and
      // exclusions changed since resolution. Aggregate references must name their file sources.
      for (const reference of references) {
        const aggregate = reference.kind === "git-diff" || reference.kind === "problems";
        if (aggregate && reference.paths === undefined) return err({ kind: "invalid_input", message: `${reference.label} can't be attached without its source paths` });
        const paths = aggregate ? reference.paths ?? [] : reference.kind === "file" || reference.kind === "folder" ? [reference.source] : [];
        for (const target of paths) {
          const verdict = this.#exclusion.check({ kind: "read", target });
          if (verdict.excluded) return err({ kind: "invalid_input", message: `${reference.label} can't be attached: it's ${verdict.reason}` });
        }
      }
      const attachments = [...references, ...images];
      // Only what the request itself says, so a retry with the same key matches even after the session's defaults change.
      const overrides = { agent: parsed.data.agent, model: parsed.data.model, effort: parsed.data.effort, role: parsed.data.role };
      const plain = attachments.length === 0 && Object.values(overrides).every((value) => value === undefined);
      const fingerprint = plain ? sha256(prompt) : sha256(JSON.stringify({ prompt, attachments, ...overrides }));
      if (operationKey !== undefined) {
        const existing = this.#turns.findByOperationKey(sessionId, operationKey);
        if (existing) {
          if (existing.requestFingerprint === fingerprint) return ok(this.#toTurn(existing));
          return err({ kind: "conflict", message: `operationKey "${operationKey}" was already used for a different prompt in this session` });
        }
      }
      const held = this.#turns.listTurns(sessionId).filter((turn) => this.#holds(turn)).length;
      if (held >= this.#limits.maxQueuedTurnsPerSession) {
        return err({ kind: "busy", message: `This session already has ${held} turns queued or running (limit ${this.#limits.maxQueuedTurnsPerSession})` });
      }
      // Supervised (design: "Supervised mode"): a new message accepts the changes still awaiting review.
      const reviewing = this.#turns.listTurns(sessionId).find((turn) => this.#holds(turn));
      if (reviewing?.state === "awaiting_review" && !this.#reviewing.has(reviewing.id)) this.#finishReview(reviewing, "approve", REVIEW_IMPLICIT_REASON);
      const now = this.#now();
      const record: TurnRecord = {
        id: this.#ids.turn(),
        sessionId,
        ordinal: this.#turns.nextOrdinal(sessionId),
        state: "queued",
        prompt,
        operationKey: operationKey ?? null,
        requestFingerprint: fingerprint,
        ...(parsed.data.role === undefined ? {} : { role: parsed.data.role }),
        step: 0,
        error: null,
        stop: null,
        agent,
        model,
        effort,
        attachments,
        createdAt: now,
        updatedAt: now,
        endedAt: null,
        revertedBy: null,
      };
      // The first prompt names an untitled session right away; the `cheap` role may improve it after.
      const title = session.titleSource === "default" ? titleFromPrompt(prompt) : undefined;
      // Inherit restrictions, not extra grants; an ancestor ask cannot be undone by the child.
      const inherited = inheritedPermissions?.map(layer => {
        if (!("config" in layer) || typeof layer.config !== "object" || layer.config === null) return layer;
        const config = layer.config as Record<string, unknown>;
        return Array.isArray(config.rules) ? { ...layer, config: { ...config, rules: config.rules.filter(rule => !(typeof rule === "object" && rule !== null && "decision" in rule && rule.decision === "allow")) } } : layer;
      });
      const constrained = inherited?.length ? { ...definition, permissionLayers: [...(definition.permissionLayers ?? []), ...inherited] } : definition;
      this.#agentDefinitions.set(record.id, inheritedToolTags === undefined ? constrained : { ...constrained, inheritedToolTags });
      const snapshot = this.#agentDefinitions.get(record.id)!;
      let committedRevert = false;
      this.#tx(() => {
        // A new message makes a pending "Restore to here" final (R11.2): the hidden turns stay hidden.
        committedRevert = this.#turns.commitRevert(sessionId);
        this.#turns.insertTurn(record);
        this.#jobs?.create({ id: `turn:${record.id}`, kind: session.parent ? "subagent" : "turn", scope: sessionId, turnId: record.id, payload: { ...admittedJobAgent(definition, snapshot), ...(!this.#jobRecovery ? {requiresOwner:true} : {}), ...(session.parent ? { requiresOwner: !this.#jobRecovery || !this.#turns.listTurns(session.parent.sessionId).some(candidate => this.#turns.toolCallsForTurn(candidate.id).some(call => call.id === session.parent!.toolCallId)), parent: this.#jobs.forTurn(this.#turns.listTurns(session.parent.sessionId).find(candidate => this.#turns.toolCallsForTurn(candidate.id).some(call => call.id === session.parent!.toolCallId))?.id ?? "")?.payload } : {}) }, now: this.#clock() });
        this.#turns.indexText({ sessionId, turnId: record.id, role: "user", text: prompt });
        if (title !== undefined) this.#sessions.update(sessionId, { title, titleSource: "auto" }, now);
        this.#refreshSessionStatus(sessionId, now);
      });
      if (deferred) return ok(this.#toTurn(record));
      if (committedRevert) this.#events.emit({ type: "session.reverted", data: { sessionId, revert: null } });
      if (title !== undefined || committedRevert) this.#events.emit({ type: "session.updated", data: { sessionId } });
      if (title !== undefined) this.#improveTitle(sessionId, record.id, prompt, model, title);
      this.#emitState(record, null, null);
      this.#ready.push(record.id);
      this.#pump();
      return ok(this.#toTurn(this.#mustGet(record.id)));
    });
  }

  /** Dispatch only after the caller has committed its outer admission transaction. */
  dispatch(turnId: TurnId): void {
    const turn = this.#turns.getTurn(turnId);
    if (!turn || this.#active.has(turnId) || this.#ready.includes(turnId)) return;
    this.#emitState(turn, null, null); this.#ready.push(turnId); this.#pump();
  }

  wake(): void { this.recover(); this.#pump(); }

  /** The same deterministic head and states used by explicit steering. */
  steeringTarget(sessionId: SessionId): Result<{ turn: Turn; admittedPrompt: string | null; draftNeedsHook: boolean; signal: AbortSignal | null } | null, EngineError> {
    return this.#guard(() => {
      if (this.#closing || this.#dataMaintenance) return err({ kind: "unavailable", message: "The Core is not accepting steering." });
      if (!this.#sessions.get(sessionId)) return err({ kind: "not_found", message: `No session ${sessionId}` });
      const head = this.#turns.listTurns(sessionId).find(turn => this.#holds(turn));
      const signal = head ? this.#active.get(head.id)?.controller.signal ?? null : null;
      if (!head || !STEERABLE.has(head.state) || signal?.aborted) return ok(null);
      let draftNeedsHook = Boolean(this.#hooks.userPromptSubmit);
      try { draftNeedsHook = this.#hooks.requiresPromptAdmission?.(sessionId) ?? draftNeedsHook; }
      catch { draftNeedsHook = true; }
      return ok({ turn: this.#toTurn(head), admittedPrompt: this.#turns.admittedPrompt(head.id), draftNeedsHook, signal });
    });
  }

  /** Resolve a submission retry before Auto chooses an effect, including after Core restart. */
  findSubmission(sessionId: SessionId, input: unknown): Result<import("@mermaide/protocol").AutoSendResult | null, EngineError> {
    const parsed = CreateTurnRequest.safeParse(input);
    if (!parsed.success) return err({ kind: "invalid_input", message: parsed.error.message });
    return this.#guard<import("@mermaide/protocol").AutoSendResult | null>(() => {
      const { prompt, operationKey, references = [], images = [], agent, model, effort, role } = parsed.data;
      if (!this.#sessions.get(sessionId)) return err({ kind: "not_found", message: `No session ${sessionId}` });
      if (operationKey === undefined) return ok(null);
      const turn = this.#turns.findByOperationKey(sessionId, operationKey);
      if (turn) {
        const attachments = [...references, ...images];
        const plain = attachments.length === 0 && [agent, model, effort, role].every(value => value === undefined);
        const fingerprint = plain ? sha256(prompt) : sha256(JSON.stringify({ prompt, attachments, agent, model, effort, role }));
        if (turn.requestFingerprint === fingerprint) return ok({ kind: "queued", turn: this.#toTurn(turn) });
      } else {
        const steer = this.#turns.findSteerByOperationKey(sessionId, operationKey);
        if (!steer) return ok(null);
        if (steer.text === prompt && references.length === 0 && images.length === 0 && [agent, model, effort, role].every(value => value === undefined)) return ok({ kind: "steered", steer: toSteer(steer) });
      }
      return err({ kind: "conflict", message: `operationKey "${operationKey}" was already used for different input in this session` });
    });
  }

  /**
   * Steer the session's running turn (R2.9). The message is saved as pending and reaches the
   * model at the turn's next tool boundary: after the running tools' results, or, when the
   * model answers without tools, in one more model call instead of ending the turn. A turn
   * that ends first (failed, interrupted) drops it, and says so.
   */
  steer(sessionId: SessionId, input: unknown): Result<Steer, EngineError> {
    const parsed = SteerRequest.safeParse(input ?? {});
    if (!parsed.success) {
      return err({ kind: "invalid_input", message: parsed.error.issues.map((issue) => `${issue.path.join(".") || "body"}: ${issue.message}`).join("; ") });
    }
    return this.#guard(() => {
      if (this.#closing || this.#dataMaintenance) return err({ kind: "unavailable", message: this.#dataMaintenance ? "The Core is paused for data maintenance" : "The Core is shutting down" });
      if (!this.#sessions.get(sessionId)) return err({ kind: "not_found", message: `No session ${sessionId}` });
      const { prompt, operationKey } = parsed.data;
      if (operationKey !== undefined) {
        const existing = this.#turns.findSteerByOperationKey(sessionId, operationKey);
        if (existing) {
          if (existing.text === prompt) return ok(toSteer(existing));
          return err({ kind: "conflict", message: `operationKey "${operationKey}" was already used for a different message in this session` });
        }
      }
      const head = this.#turns.listTurns(sessionId).find((turn) => this.#holds(turn));
      if (!head || !STEERABLE.has(head.state)) {
        return err({ kind: "conflict", message: "No turn is running in this session, so there's nothing to steer. Send the message as a new turn." });
      }
      const now = this.#now();
      const record: SteerRecord = { id: this.#ids.steer(), sessionId, turnId: head.id, text: prompt, status: "pending", operationKey: operationKey ?? null, step: null, createdAt: now, updatedAt: now };
      this.#tx(() => {
        this.#turns.insertSteer(record);
        this.#turns.indexText({ sessionId, turnId: head.id, role: "user", text: prompt });
      });
      this.#emitSteer(record);
      return ok(toSteer(record));
    });
  }

  /** Resolves once every title the `cheap` role is writing is done. */
  async whenTitled(): Promise<void> {
    while (this.#titling.size > 0) await Promise.all([...this.#titling]);
  }

  /** Ask the titler for a better title, and use it unless the user renamed the session meanwhile. */
  #improveTitle(sessionId: SessionId, turnId: TurnId, prompt: string, model: string | null, quick: string): void {
    const titler = this.#titler;
    if (!titler) return;
    const work = titler({ sessionId, turnId, prompt, model, signal: this.#titleAbort.signal })
      .then((raw) => {
        const title = raw === null ? null : cleanTitle(raw);
        if (title === null || title === quick || this.#closing) return;
        const current = this.#sessions.get(sessionId);
        if (current?.titleSource !== "auto" || current.title !== quick) return;
        if (this.#sessions.update(sessionId, { title }, this.#now())) this.#events.emit({ type: "session.updated", data: { sessionId } });
      })
      // A failed title is only cosmetic: the quick title stays.
      .catch((error: unknown) => {
        if (error instanceof StoreError) this.#reportFailure(turnId, error);
      })
      .finally(() => this.#titling.delete(work));
    this.#titling.add(work);
  }

  get(turnId: TurnId): Result<Turn, EngineError> {
    return this.#guard(() => {
      const turn = this.#turns.getTurn(turnId);
      return turn ? ok(this.#toTurn(turn)) : err({ kind: "not_found", message: `No turn ${turnId}` });
    });
  }

  /** Authoritative metadata for active tools; never provider IDs, arguments or output. */
  workerTools(turnId: TurnId): Result<{ tools: { id: string; name: string; status: ToolCallStatus }[]; truncated: boolean }, EngineError> {
    return this.#guard(() => {
      const turn = this.#turns.getTurn(turnId);
      if (!turn) return err({ kind: "not_found", message: `No turn ${turnId}` });
      const calls = this.#turns.toolCallsForStep(turn.id, turn.step).filter(call => call.status === "running");
      return ok({ tools: calls.slice(0, 100).map(call => ({ id: call.id, name: call.name, status: call.status })), truncated: calls.length > 100 });
    });
  }

  list(sessionId: SessionId): Result<Turn[], EngineError> {
    return this.#guard(() => {
      if (!this.#sessions.get(sessionId)) return err({ kind: "not_found", message: `No session ${sessionId}` });
      return ok(this.#turns.listTurns(sessionId).map((turn) => this.#toTurn(turn)));
    });
  }

  /** Abort a turn. A running turn is signalled and ends `interrupted` once its tools settle. */
  /** A host adapter lost its execution lease. Stop its work without fabricating a user decision. */
  interruptExternalTurn(turnId: TurnId, reason: string): Result<Turn, EngineError> {
    return this.#guard(() => {
      const turn = this.#turns.getTurn(turnId);
      if (!turn) return err({ kind: "not_found", message: `No turn ${turnId}` });
      if (!["queued", "preparing", "calling_model", "running_tools", "awaiting_user"].includes(turn.state)) return err({ kind: "conflict", message: "This external turn cannot be interrupted at its current boundary." });
      const active = this.#active.get(turnId);
      if (active?.controller.signal.aborted) return ok(this.#toTurn(turn));
      active?.controller.abort(new TurnAbort("shutdown"));
      this.#unready(turnId);
      const interrupted = this.#interruptByUser(turn, "", [], reason);
      this.#stalled.delete(turnId); this.#pump();
      return ok(this.#toTurn(interrupted));
    });
  }

  abort(turnId: TurnId): Result<Turn, EngineError> {
    return this.#guard(() => {
      const turn = this.#turns.getTurn(turnId);
      if (!turn) return err({ kind: "not_found", message: `No turn ${turnId}` });
      const compacting = this.#manualCompactions.get(turn.sessionId);
      if (compacting) { compacting.controller.abort(new TurnAbort("user")); return ok(this.#toTurn(turn)); }
      if (["queued","preparing","calling_model","running_tools","awaiting_user"].includes(turn.state) && this.#jobs?.forTurn(turnId)) this.#jobs.cancel(`turn:${turnId}`,this.#clock());
      const active = this.#active.get(turnId);
      if (active) {
        // Already stopping for another reason (shutdown or a storage failure): remember the
        // request so recovery ends the turn instead of continuing it.
        if (active.controller.signal.aborted) this.#abortRequested.add(turnId);
        else active.controller.abort(new TurnAbort("user"));
        return ok(this.#toTurn(turn));
      }
      if (turn.state === "interrupted" && this.#hasUnreviewedCutOff(turn)) {
        // Dismiss a crash-interrupted turn instead of resuming it. Later turns in the session can run.
        const dismissed = this.#dismissCutOff(turn);
        this.#pump();
        return ok(this.#toTurn(dismissed));
      }
      switch (turn.state) {
        case "queued":
        case "preparing":
        case "calling_model":
        case "running_tools":
        case "awaiting_user": {
          this.#unready(turnId);
          let interrupted: TurnRecord;
          try {
            interrupted = this.#interruptByUser(turn, "");
          } catch (error) {
            // Keep the request so the next recovery pass ends the turn instead of continuing it.
            if (error instanceof StoreError) this.#abortRequested.add(turnId);
            throw error;
          }
          this.#stalled.delete(turnId);
          this.#pump();
          return ok(this.#toTurn(interrupted));
        }
        case "awaiting_review":
        case "completed":
        case "failed":
        case "interrupted":
          return err({ kind: "conflict", message: `Turn ${turnId} is ${turn.state} and can't be aborted` });
        default: {
          const _exhaustive: never = turn.state;
          return _exhaustive;
        }
      }
    });
  }

  /**
   * Resume an interrupted turn. Tool calls cut off mid-run are never re-run: side-effect calls
   * get a result saying they were interrupted, and the model decides what to do next.
   */
  resume(turnId: TurnId): Result<Turn, EngineError> {
    return this.#guard(() => {
      const turn = this.#turns.getTurn(turnId);
      if (!turn) return err({ kind: "not_found", message: `No turn ${turnId}` });
      if (turn.state !== "interrupted") return err({ kind: "conflict", message: `Turn ${turnId} is ${turn.state}; only an interrupted turn can be resumed` });
      if (this.#closing || this.#dataMaintenance) return err({ kind: "unavailable", message: this.#dataMaintenance ? "The Core is paused for data maintenance" : "The Core is shutting down" });
      const later = this.#turns.listTurns(turn.sessionId).filter((candidate) => candidate.ordinal > turn.ordinal);
      const neverStarted = (candidate: TurnRecord) => candidate.state === "queued" || (!holdsSession(candidate.state) && this.#turns.turnMessages(candidate.id).length === 0);
      if (!later.every(neverStarted)) {
        return err({ kind: "conflict", message: "A later turn in this session has already started, so this one can't be resumed" });
      }
      const now = this.#now();
      const resumed = this.#turns.transaction(() => {
      this.#jobs?.reopen(`turn:${turn.id}`,this.#clock());
      return this.#commit(turn, "preparing", {
        reason: "resumed by user",
        error: null,
        endedAt: null,
        with: () => {
          for (const call of this.#turns.toolCallsForStep(turn.id, turn.step)) {
            if (call.status === "interrupted" && call.output === null) {
              this.#turns.updateToolCall(call.id, { status: "interrupted", output: CRASH_REPAIR_CONTENT, isError: true, endedAt: now });
            }
          }
        },
      });
      });
      this.#ready.push(turn.id);
      this.#pump();
      return ok(this.#toTurn(resumed));
    });
  }

  /** Answer a pending approval. Each approval id works exactly once. */
  answer(approvalId: ApprovalId, decision: "allow" | "deny"): Result<Turn, EngineError> {
    return this.#guard(() => {
      if (decision === "allow") this.#audit?.({kind:"approval.intent",phase:"intent",status:"allowed",subject:createHash("sha256").update(approvalId).digest("hex")});
      const now = this.#now();
      let schedule = false;
      let outcome: Result<{ turn: TurnRecord; call: ToolCallRecord }, EngineError>;
      try {
        outcome = this.#answerInTransaction(approvalId, decision, now, () => (schedule = true));
      } catch (error) {
        // Rolled back, so the approval is still pending and can be answered once the turn is waiting for it.
        if (error instanceof ConflictSignal) return err({ kind: "conflict", message: error.message });
        throw error;
      }
      if (!outcome.ok) return outcome;
      const { turn, call } = outcome.value;
      this.#emitToolCall(turn, call.id, call.name, decision === "allow" ? "approved" : "denied");
      const after = this.#mustGet(turn.id);
      if (schedule) {
        this.#emitState(after, "awaiting_user", "approvals answered");
        this.#ready.push(turn.id);
        this.#pump();
      }
      return ok(this.#toTurn(after));
    });
  }

  #answerInTransaction(
    approvalId: ApprovalId,
    decision: "allow" | "deny",
    now: string,
    onAllAnswered: () => void,
  ): Result<{ turn: TurnRecord; call: ToolCallRecord }, EngineError> {
    return this.#tx((): Result<{ turn: TurnRecord; call: ToolCallRecord }, EngineError> => {
      const approval = this.#turns.claimApproval(approvalId);
      if (!approval) return err({ kind: "not_found", message: `No pending approval ${approvalId}. Each approval id works once.` });
      const turn = this.#mustGet(approval.turnId);
      if (turn.state !== "awaiting_user") throw new ConflictSignal(`Turn ${turn.id} is ${turn.state} and isn't waiting for approvals yet`);
      const call = this.#turns.toolCallsForTurn(turn.id).find((candidate) => candidate.id === approval.toolCallId);
      if (!call) throw new Error(`Approval ${approvalId} points at a missing tool call`);
      if (decision === "allow") this.#turns.updateToolCall(call.id, { status: "approved" });
      else this.#turns.updateToolCall(call.id, { status: "denied", output: "The user denied this tool call.", isError: true, endedAt: now });
      // The approval's card is answered in the same transaction, wherever the answer came from.
      const card = this.#turns.attentionBySource(attentionSource.approval(approval.id));
      if (card?.status === "pending") this.#resolveCard(card, "answered", { optionId: decision, text: null }, now);
      if (!this.#stepWaiting(turn)) {
        this.#turns.transition({ turnId: turn.id, from: "awaiting_user", to: "running_tools", at: now, reason: "approvals answered" });
        this.#refreshSessionStatus(turn.sessionId, now);
        onAllAnswered();
      }
      return ok({ turn, call });
    });
  }

  /**
   * Approve or reject a Supervised turn's changes as a whole (R2.3), which ends its review. A
   * rejection first undoes the changes through the review gate (task 3.5's snapshots); the turn
   * completes only once that worked, so a failed undo leaves the review open. Task 3.5 decides
   * hunks one by one and finishes the review through this same path.
   */
  async reviewTurn(turnId: TurnId, input: unknown): Promise<Result<Turn, EngineError>> {
    const parsed = ReviewDecisionRequest.safeParse(input ?? {});
    if (!parsed.success) return err({ kind: "invalid_input", message: parsed.error.issues.map((issue) => `${issue.path.join(".") || "body"}: ${issue.message}`).join("; ") });
    return this.#decideReview(turnId, parsed.data.decision);
  }

  async #decideReview(turnId: TurnId, decision: ReviewDecision): Promise<Result<Turn, EngineError>> {
    const checked = this.#guard((): Result<TurnRecord, EngineError> => {
      const turn = this.#turns.getTurn(turnId);
      if (!turn) return err({ kind: "not_found", message: `No turn ${turnId}` });
      if (turn.state !== "awaiting_review") return err({ kind: "conflict", message: `Turn ${turnId} is ${turn.state}, not awaiting review` });
      if (this.#reviewing.has(turn.id)) return err({ kind: "conflict", message: "The changes of this turn are being undone already" });
      return ok(turn);
    });
    if (!checked.ok) return checked;
    const turn = checked.value;
    if (decision === "reject") {
      const gate = this.#reviewGate;
      if (!gate) return err({ kind: "unavailable", message: "This Core can't undo a turn's changes yet, because checkpoints aren't available. Approve them, or undo them yourself and then approve." });
      this.#reviewing.add(turn.id);
      try {
        let undone: Result<void, EngineError>;
        try {
          undone = await gate.reject({ sessionId: turn.sessionId, turnId: turn.id, files: this.#editedFiles(turn.id) });
        } catch (error) {
          undone = err({ kind: "unavailable", message: `The changes couldn't be undone: ${error instanceof Error ? error.message : String(error)}` });
        }
        if (!undone.ok) return undone;
      } finally {
        this.#reviewing.delete(turn.id);
      }
    }
    return this.#guard(() => {
      const current = this.#mustGet(turn.id);
      if (current.state !== "awaiting_review") return err({ kind: "conflict", message: `Turn ${turnId} is ${current.state}, not awaiting review` });
      const done = this.#finishReview(current, decision, decision === "approve" ? REVIEW_APPROVED_REASON : REVIEW_REJECTED_REASON);
      this.#pump();
      return ok(this.#toTurn(done));
    });
  }

  /** End a review: the turn completes and its review card is answered, in one transaction. */
  #finishReview(turn: TurnRecord, decision: ReviewDecision, reason: string): TurnRecord {
    if (decision === "approve") this.#audit?.({kind:"review.intent",phase:"intent",session:turn.sessionId,turn:turn.id,status:"approved"});
    const now = this.#now();
    const done = this.#commit(turn, "completed", {
      reason,
      endedAt: now,
      with: () => {
        const card = this.#turns.attentionBySource(attentionSource.review(turn.id));
        if (card?.status === "pending") this.#resolveCard(card, "answered", { optionId: decision, text: null }, now);
      },
    });
    this.#agentDefinitions.delete(turn.id);
    // What's on disk now is what the user kept; the Changes view shows the turn as reviewed.
    if (decision === "approve") this.#reviewGate?.approved?.({ sessionId: turn.sessionId, turnId: turn.id });
    if (reason !== REVIEW_IMPLICIT_REASON) this.#routing?.review({ sessionId: turn.sessionId, turnId: turn.id, decision: decision === "approve" ? "accepted" : "rejected" });
    return done;
  }

  /**
   * Every hunk of a Supervised turn's review is decided (task 3.5): the review ends. All accepted
   * approves it; all rejected rejects it (the hunks are undone already); a mix completes it and
   * the next prompt names the files whose changes were partly undone.
   */
  hunksDecided(turnId: TurnId, outcome: HunkOutcome): void {
    const turn = this.#turns.getTurn(turnId);
    if (!turn || turn.state !== "awaiting_review" || this.#reviewing.has(turnId)) return;
    const files = outcome.rejectedFiles.join(", ");
    const reason = outcome.rejected === 0 ? REVIEW_APPROVED_REASON : outcome.accepted === 0 ? REVIEW_REJECTED_REASON : `${REVIEW_PARTIAL_REASON}: ${files.length > 1000 ? `${files.slice(0, 999)}…` : files}`;
    this.#finishReview(turn, outcome.accepted === 0 && outcome.rejected > 0 ? "reject" : "approve", reason);
    this.#pump();
  }

  /** The turn holding the session (queued, running, or waiting on the user), if any. */
  holdingTurn(sessionId: SessionId): { readonly turnId: TurnId; readonly state: TurnState } | null {
    const turn = this.#turns.listTurns(sessionId).find((candidate) => this.#holds(candidate));
    return turn ? { turnId: turn.id, state: turn.state } : null;
  }

  /** Every file the turn's tool calls reported changing. */
  editedFiles(turnId: TurnId): readonly string[] {
    return this.#editedFiles(turnId);
  }

  /**
   * The system prompt the session's last model call used, section by section with token counts
   * (R17.6). Before any call since the Core started, a preview from the session's agent and file set.
   */
  promptContext(sessionId: SessionId): Result<PromptContext, EngineError> {
    return this.#guard(() => {
      const session = this.#sessions.get(sessionId);
      if (!session) return err({ kind: "not_found", message: `No session ${sessionId}` });
      const last = this.#promptContexts.get(sessionId);
      if (last) return ok(last);
      const agent = this.agents.resolve(session.agent);
      const built = this.#prompt.build({ sessionId, turnId: null, agent, model: session.model, prompt: "", ...this.#fileSet(this.#turns.history(sessionId)), tools: new Set(this.#offeredTools(agent).map((tool) => tool.name)) });
      return ok(promptContext({ sessionId, turnId: null, step: null, at: null, prompt: built }));
    });
  }

  /** What change review needs from the engine (task 3.5). */
  get reviewHost(): ReviewHost {
    return { holdingTurn: (sessionId) => this.holdingTurn(sessionId), editedFiles: (turnId) => this.editedFiles(turnId), hunksDecided: (turnId, outcome) => this.hunksDecided(turnId, outcome) };
  }

  // ── Attention cards (R2.12) ──────────────────────────────────────────────────

  /** Cards, oldest first: the pending ones by default, or all. */
  listAttention(query: unknown): Result<Attention[], EngineError> {
    const parsed = AttentionQuery.safeParse(query ?? {});
    if (!parsed.success) return err({ kind: "invalid_input", message: parsed.error.issues.map((issue) => `${issue.path.join(".") || "query"}: ${issue.message}`).join("; ") });
    const { status, session, limit } = parsed.data;
    return this.#guard(() => ok(this.#turns.listAttention({ pending: status === "pending", limit, ...(session === undefined ? {} : { sessionId: session }) })));
  }

  getAttention(id: AttentionId): Result<Attention, EngineError> {
    return this.#guard(() => {
      const card = this.#turns.getAttention(id);
      return card ? ok(card) : err({ kind: "not_found", message: `No attention card ${id}` });
    });
  }

  /**
   * Answer a card, from any surface. The first answer resolves it, in the same transaction as
   * what it unblocks, and the resolved card goes out as one `mermaide.attention` event so every
   * surface clears it. Sending the same answer again returns the card; a different one is a conflict.
   */
  async answerAttention(id: AttentionId, input: unknown): Promise<Result<Attention, EngineError>> {
    const found = this.getAttention(id);
    if (!found.ok) return found;
    const card = found.value;
    const answer = parseAnswer(card, input);
    if (!answer.ok) return answer;
    const settled = this.#alreadySettled(card, answer.value);
    if (settled) return settled;
    if (!["deny","reject","cancel"].includes(answer.value.optionId ?? "")) {
      try { this.#audit?.({kind:"approval.intent",phase:"intent",attention:id,session:card.sessionId,turn:card.turnId}); } catch { return err({kind:"unavailable",message:"Audit evidence is unavailable. Inspect Doctor before starting more work."}); }
    }
    let outcome: Result<unknown, EngineError>;
    switch (card.kind) {
      case "permission": {
        const option = answer.value.optionId;
        // "Always allow" saves the card's rules first; if that fails, the card stays pending.
        const saved = option === "always_workspace" || option === "always_user" ? this.#rememberRules(card, option === "always_workspace" ? "workspace" : "user") : ok(undefined);
        if (!saved.ok) outcome = saved;
        // An ask outside a tool call: no turn waits, whoever asked learns the answer from the card.
        else if (card.detail.toolCallId === null) outcome = this.#resolveRaised(card, "answered", answer.value);
        else outcome = this.answer(card.detail.approvalId, option === "deny" ? "deny" : "allow");
        break;
      }
      case "question":
        outcome = card.detail.toolCallId === null ? this.#resolveRaised(card, "answered", answer.value) : this.#answerQuestion(card, answer.value);
        break;
      case "review":
        outcome = card.turnId === null ? err({ kind: "conflict", message: "This review has no turn" }) : await this.#decideReview(card.turnId, answer.value.optionId === "reject" ? "reject" : "approve");
        break;
      case "budget":
      case "hook":
      case "task":
      case "bugfix":
        outcome = this.#resolveRaised(card, "answered", answer.value);
        break;
      default: {
        const _exhaustive: never = card;
        return _exhaustive;
      }
    }
    const now = this.getAttention(id);
    if (!outcome.ok) {
      // Another surface answered it the same way meanwhile: that's this answer too.
      if (now.ok && now.value.status === "answered" && sameAnswer(now.value.answer, answer.value)) return now;
      return outcome;
    }
    return now;
  }

  /** The stored result for a card that's no longer pending, or undefined while it's pending. */
  #alreadySettled(card: Attention, answer: AttentionAnswer): Result<Attention, EngineError> | undefined {
    switch (card.status) {
      case "pending":
        return undefined;
      case "answered":
        return sameAnswer(card.answer, answer) ? ok(card) : err({ kind: "conflict", message: "This was already answered, with a different answer." });
      case "cancelled":
        return err({ kind: "conflict", message: "This no longer needs an answer: what asked it has stopped." });
      default: {
        const _exhaustive: never = card.status;
        return _exhaustive;
      }
    }
  }

  /**
   * Raise a card for a budget pause (task 13.2), a hook's "ask" (task 4.5), or a failed spec task (task 5.5). Raising again from
   * the same `source` returns the card already raised. The session shows as waiting on the user
   * while it's pending; the producer learns the answer from `whenResolved`.
   */
  raiseAttention(input: RaiseAttention): Result<Attention, EngineError> {
    return this.#guard(() => {
      if (!this.#sessions.get(input.sessionId)) return err({ kind: "not_found", message: `No session ${input.sessionId}` });
      const turnId = input.turnId ?? null;
      if (turnId !== null && this.#turns.getTurn(turnId)?.sessionId !== input.sessionId) return err({ kind: "not_found", message: `No turn ${turnId} in session ${input.sessionId}` });
      if (input.source.length === 0 || input.source.length > 200) return err({ kind: "invalid_input", message: "source: 1 to 200 characters" });
      const source = `${input.kind}:${input.source}`;
      const now = this.#now();
      return this.#tx(() => {
        const existing = this.#turns.attentionBySource(source);
        if (existing) return ok(existing);
        const card = this.#card(raisedCard(input), now);
        this.#turns.insertAttention({ attention: card, source });
        this.#pendingAttentionEvents.push(card);
        this.#refreshSessionStatus(input.sessionId, now);
        return ok(card);
      });
    });
  }

  /**
   * Ask for permission outside a tool call (task 5.5: the spec task verifier's commands). The card
   * has its own single-use approval id and, when the policy can save them, "Always allow" rules;
   * the asker waits with `whenResolved` and withdraws it with `cancelAttention`.
   */
  askPermission(input: AskPermission): Result<Attention, EngineError> {
    return this.#guard(() => {
      if (!this.#sessions.get(input.sessionId)) return err({ kind: "not_found", message: `No session ${input.sessionId}` });
      if (input.purpose.trim().length === 0) return err({ kind: "invalid_input", message: "purpose: say what the ask is for" });
      const approvalId = this.#ids.approval();
      const rules = this.#policy.remember ? (input.rules ?? []) : [];
      const now = this.#now();
      return this.#tx(() => {
        const card = this.#card(detachedPermissionCard({ ...input, rules, approvalId }), now);
        this.#turns.insertAttention({ attention: card, source: attentionSource.approval(approvalId) });
        this.#pendingAttentionEvents.push(card);
        this.#refreshSessionStatus(input.sessionId, now);
        return ok(card);
      });
    });
  }

  /** Withdraw a budget, hook, or task card, or a permission ask outside a tool call, that no longer needs an answer. */
  cancelAttention(id: AttentionId): Result<Attention, EngineError> {
    const found = this.getAttention(id);
    if (!found.ok) return found;
    const card = found.value;
    const raised = card.kind === "budget" || card.kind === "hook" || card.kind === "task" || card.kind === "bugfix" || (card.kind === "permission" && card.detail.toolCallId === null);
    if (!raised) return err({ kind: "invalid_input", message: `A ${card.kind} card ends with its turn; it can't be withdrawn on its own` });
    if (card.status !== "pending") return ok(card);
    const outcome = this.#resolveRaised(card, "cancelled", null);
    return outcome.ok ? this.getAttention(id) : outcome;
  }

  /** Resolves with the card once it's answered or cancelled, or with undefined if `signal` aborts first. */
  whenResolved(id: AttentionId, signal?: AbortSignal): Promise<Attention | undefined> {
    return new Promise((resolve) => {
      let stop = (): void => undefined;
      const finish = (card: Attention | undefined) => {
        stop();
        resolve(card);
      };
      const unsubscribe = this.#events.subscribe((event) => {
        if (event.type !== "mermaide.attention") return;
        const data = AttentionEvent.safeParse(event.data);
        if (data.success && data.data.attention.id === id && data.data.attention.status !== "pending") finish(data.data.attention);
      });
      const onAbort = () => finish(undefined);
      stop = () => {
        unsubscribe();
        signal?.removeEventListener("abort", onAbort);
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      if (signal?.aborted) return finish(undefined);
      const current = this.getAttention(id);
      if (!current.ok) finish(undefined);
      else if (current.value.status !== "pending") finish(current.value);
    });
  }

  /** The `question` call gets the answer as its result; the turn goes on once nothing else in the step waits. */
  #answerQuestion(card: Extract<Attention, { kind: "question" }>, answer: AttentionAnswer): Result<Turn, EngineError> {
    return this.#guard(() => {
      const turnId = card.turnId;
      if (turnId === null) return err({ kind: "conflict", message: "This question has no turn" });
      const now = this.#now();
      let schedule = false;
      let call: ToolCallRecord;
      try {
        call = this.#tx(() => {
          const turn = this.#mustGet(turnId);
          if (turn.state !== "awaiting_user") throw new ConflictSignal(`Turn ${turn.id} is ${turn.state} and isn't waiting for an answer`);
          const asked = this.#turns.toolCallsForTurn(turn.id).find((candidate) => candidate.id === card.detail.toolCallId);
          if (asked?.status !== "awaiting_answer") throw new ConflictSignal("The question isn't waiting for an answer");
          if (!this.#resolveCard(card, "answered", answer, now)) throw new ConflictSignal("This was already answered.");
          this.#turns.updateToolCall(asked.id, { status: "completed", output: this.#redactor.redact(questionResult(card, answer)).text, isError: false, endedAt: now });
          if (!this.#stepWaiting(turn)) {
            this.#turns.transition({ turnId: turn.id, from: "awaiting_user", to: "running_tools", at: now, reason: "question answered" });
            this.#refreshSessionStatus(turn.sessionId, now);
            schedule = true;
          }
          return asked;
        });
      } catch (error) {
        if (error instanceof ConflictSignal) return err({ kind: "conflict", message: error.message });
        throw error;
      }
      const after = this.#mustGet(turnId);
      this.#emitToolCall(after, call.id, call.name, "completed");
      if (schedule) {
        this.#emitState(after, "awaiting_user", "question answered");
        this.#ready.push(after.id);
        this.#pump();
      }
      return ok(this.#toTurn(after));
    });
  }

  #resolveRaised(card: Attention, status: "answered" | "cancelled", answer: AttentionAnswer | null): Result<Attention, EngineError> {
    return this.#guard(() => {
      const now = this.#now();
      try {
        this.#tx(() => {
          if (!this.#resolveCard(card, status, answer, now)) throw new ConflictSignal("This was already answered.");
          this.#refreshSessionStatus(card.sessionId, now);
        });
      } catch (error) {
        if (error instanceof ConflictSignal) return err({ kind: "conflict", message: error.message });
        throw error;
      }
      return ok(card);
    });
  }

  #card(draft: CardDraft, now: string): Attention {
    return { ...draft, id: this.#ids.attention(), status: "pending", answer: null, createdAt: now, resolvedAt: null };
  }

  /** Store a card (once per source) and emit it after the transaction commits. Call inside `#tx`. */
  #raiseCard(draft: CardDraft, source: string, now: string): void {
    const card = this.#card(draft, now);
    if (this.#turns.insertAttention({ attention: card, source })) this.#pendingAttentionEvents.push(card);
  }

  /** Answer or cancel a pending card; false when it was already resolved. Call inside `#tx`. */
  #resolveCard(card: Attention, status: "answered" | "cancelled", answer: AttentionAnswer | null, now: string): boolean {
    if (!this.#turns.resolveAttention({ id: card.id, status, answer, at: now })) return false;
    this.#pendingAttentionEvents.push({ ...card, status, answer, resolvedAt: now });
    return true;
  }

  /**
   * The pipeline's first two steps for a call (R38, R10.1): the exclusion check, then the policy,
   * both through the actions its tool declares. An excluded action is a hard deny, and the policy
   * isn't asked.
   */
  // A restarted custom turn cannot reconstruct its old capabilities from newer files.
  #agentForTurn(turn: TurnRecord): AgentDefinition {
    const pinned = this.#agentDefinitions.get(turn.id);
    if (pinned) {
      if (pinned.admitted?.() === false) throw new Error("The admitted agent configuration is no longer approved.");
      return pinned;
    }
    const job = this.#jobs?.forTurn(turn.id);
    if (job) {
      if ((job.payload as {requiresOwner?:boolean}).requiresOwner) throw new Error("Host-owned work lost its coordinator; start that workflow again.");
      const ancestor = (job.payload as {parent?: {agent: AgentDefinition}}).parent;
      if (ancestor) restoreJobAgent(ancestor,this.agents,ancestor.agent.name);
      const agent = restoreJobAgent(job.payload, this.agents, turn.agent); this.#agentDefinitions.set(turn.id, agent); return agent; }
    const custom = (name: string) => !BUILTIN_AGENTS.some(agent => agent.name === name);
    const parent = this.#sessions.get(turn.sessionId)?.parent;
    const owner = parent ? this.#turns.listTurns(parent.sessionId).find(candidate => this.#turns.toolCallsForTurn(candidate.id).some(call => call.id === parent.toolCallId)) : undefined;
    if (custom(turn.agent) || (parent && (!owner || custom(owner.agent)))) throw new Error("This turn no longer has its admitted agent definition snapshot. Start a new turn after reviewing the current agent configuration.");
    const agent = this.agents.resolve(turn.agent);
    this.#agentDefinitions.set(turn.id, agent);
    return agent;
  }

  #rememberToolAdmission(turnId: TurnId, callId: string, tool: Tool, outcome: ScopedOutcome): void {
    const calls = this.#toolAdmissions.get(turnId) ?? new Map();
    calls.set(callId, { tool, identity: this.#policy.admissionIdentity?.() ?? this.#policy, outcome });
    this.#toolAdmissions.set(turnId, calls);
  }

  #decidePolicy(sessionId: SessionId, tool: Tool, args: unknown, untrusted: () => UntrustedContextData, agent: AgentDefinition): ScopedOutcome {
    // A tool that declares actions but can't read these arguments fails on its own, without acting.
    const actions = tool.actionsUnknown?.(args) ? undefined : tool.permissions ? (tool.permissions(args) ?? []) : undefined;
    for (const action of actions ?? []) {
      const verdict = this.#exclusion.check(action);
      if (verdict.excluded) return { decision: "deny", reason: verdict.reason, excluded: true };
    }
    // A spec agent's write scope (its own document only, or never the spec's documents) is a hard deny too.
    const outOfScope = writeScopeDenial({ agent, effect: effectOf(tool, args), actions, toolName: tool.name });
    if (outOfScope) return { decision: "deny", reason: outOfScope, outOfScope: true };
    const outcome = outcomeOf(this.#policy.decide({ sessionId, name: tool.name, args, effect: effectOf(tool, args), actions, untrusted, agentLayers: agent.permissionLayers }));
    // A session's scoped allowance (project setup's four drafts) settles an ask, never a denial or a floor.
    if (outcome.decision === "ask" && actions !== undefined && actions.length > 0 && this.#allowances?.covers({ sessionId, agent: agent.name, actions })) return { decision: "allow" };
    return outcome;
  }

  /**
   * The untrusted text in a session's history (labeled tool output, and anything the user pasted
   * in tags), indexed on first use and then kept for the calls decided together (R10.11).
   */
  #untrustedContext(sessionId: SessionId): () => UntrustedContextData {
    let context: UntrustedContextData | undefined;
    return () => (context ??= extractUntrustedContext(historyTexts(this.#turns.history(sessionId))));
  }

  /** Write a permission card's "Always allow" rules to the file the user picked (R10.2). */
  #rememberRules(card: Extract<Attention, { kind: "permission" }>, scope: "workspace" | "user"): Result<void, EngineError> {
    const rules = card.detail.rules ?? [];
    if (!this.#policy.remember || rules.length === 0) return err({ kind: "invalid_input", message: "This permission ask has no rule to save; answer Allow or Deny." });
    const saved = this.#policy.remember({ scope, rules });
    return saved.ok ? ok(undefined) : err({ kind: "unavailable", message: `The rule wasn't saved: ${saved.error}` });
  }

  /** A card for every approval and question the step waits on. Call inside the transaction that starts the wait. */
  #raiseStepCards(turn: TurnRecord, calls: readonly ToolCallRecord[], now: string): void {
    const untrusted = this.#untrustedContext(turn.sessionId);
    for (const approval of this.#turns.pendingApprovals(turn.id)) {
      const call = calls.find((candidate) => candidate.id === approval.toolCallId);
      if (!call) continue;
      // After a restart the outcome is gone: ask the policy again for its reason and rules.
      const tool = this.#tools.get(call.name);
      const outcome = this.#asked.get(call.id) ?? (tool ? this.#decidePolicy(turn.sessionId, tool, call.args, untrusted, this.#agentForTurn(turn)) : { decision: "ask" as const });
      this.#asked.delete(call.id);
      // A hook's ask has no rules to save: "Always allow" is the policy's, not the hook's.
      const hook = "hook" in outcome ? outcome.hook : undefined;
      const rules = this.#policy.remember && hook === undefined ? (outcome.alwaysAllow ?? []) : [];
      this.#raiseCard(permissionCard({ sessionId: turn.sessionId, turnId: turn.id, approvalId: approval.id, toolCallId: call.id, toolName: call.name, args: call.args, reason: outcome.reason ?? null, rules, ...(hook === undefined ? {} : { hook }) }), attentionSource.approval(approval.id), now);
    }
    for (const call of calls) {
      if (call.status !== "awaiting_answer") continue;
      const args = QuestionArgs.safeParse(call.args);
      if (!args.success) throw new Error(`Question call ${call.id} has arguments that were accepted but no longer parse`);
      this.#raiseCard(questionCard({ sessionId: turn.sessionId, turnId: turn.id, toolCallId: call.id, args: args.data }), attentionSource.question(call.id), now);
    }
  }

  /** Whether the turn's open step still waits for an approval or an answer. */
  #stepWaiting(turn: TurnRecord): boolean {
    return this.#turns.pendingApprovals(turn.id).length > 0 || this.#turns.toolCallsForStep(turn.id, turn.step).some((call) => call.status === "awaiting_answer");
  }

  /** A `question` call: it waits for the user's answer, or fails at once when its arguments don't parse. */
  #questionCall(input: { readonly turn: TurnRecord; readonly call: { readonly callId: string; readonly name: string; readonly args: unknown }; readonly position: number; readonly effect: ToolCallRecord["effect"]; readonly now: string }): ToolCallRecord {
    const { turn, call, position, effect, now } = input;
    const args = QuestionArgs.safeParse(call.args);
    const problem = args.success ? null : `The question tool needs {"question": "…", "options": [{"label": "…"}]}: ${args.error.issues.map((issue) => `${issue.path.join(".") || "args"} ${issue.message}`).join("; ")}`;
    return {
      id: this.#ids.toolCall(),
      turnId: turn.id,
      step: turn.step,
      position,
      providerCallId: call.callId,
      name: call.name,
      args: call.args,
      effect,
      idempotencyKey: this.#idempotencyKey(turn, position, call.callId),
      status: problem === null ? "awaiting_answer" : "failed",
      output: problem,
      isError: problem === null ? null : true,
      editedFiles: [],
      createdAt: now,
      startedAt: null,
      endedAt: problem === null ? null : now,
    };
  }

  /** A call a tool-cycle warning keeps from running: it's saved as denied, with a result saying why. */
  #heldBackCall(input: { readonly turn: TurnRecord; readonly call: { readonly callId: string; readonly name: string; readonly args: unknown }; readonly position: number; readonly effect: ToolCallRecord["effect"]; readonly now: string }): ToolCallRecord {
    const { turn, call, position, effect, now } = input;
    return {
      id: this.#ids.toolCall(),
      turnId: turn.id,
      step: turn.step,
      position,
      providerCallId: call.callId,
      name: call.name,
      args: call.args,
      effect,
      idempotencyKey: this.#idempotencyKey(turn, position, call.callId),
      status: "denied",
      output: LOOP_CALL_NOT_RUN,
      isError: true,
      editedFiles: [],
      createdAt: now,
      startedAt: null,
      endedAt: now,
    };
  }

  #idempotencyKey(turn: TurnRecord, position: number, callId: string): string {
    return sha256(`mermaide-tool-call\u001f${turn.id}\u001f${turn.step}\u001f${position}\u001f${callId}`);
  }

  /** Every file the turn's tool calls changed, once each, in the order they were first changed. */
  #editedFiles(turnId: TurnId): string[] {
    return [...new Set(this.#turns.toolCallsForTurn(turnId).flatMap((call) => call.editedFiles))];
  }

  /** What to tell the model when the session's previous turn ended with its changes rejected (all, or some), or null. */
  #rejectedNote(turn: TurnRecord): string | null {
    const previous = this.#turns.listTurns(turn.sessionId).filter((candidate) => candidate.ordinal < turn.ordinal && candidate.revertedBy === null).at(-1);
    if (!previous) return null;
    const reason = this.#turns.transitions(previous.id).at(-1)?.reason ?? "";
    if (reason === REVIEW_REJECTED_REASON) return REJECTED_CHANGES_NOTE;
    if (reason.startsWith(`${REVIEW_PARTIAL_REASON}: `)) return partialRejectNote(reason.slice(REVIEW_PARTIAL_REASON.length + 2));
    return null;
  }

  /**
   * Bring turns left unfinished by a crash back to a safe state, then schedule the ones that
   * can continue on their own. Run once at startup; the Core also runs it on a backoff timer
   * while a storage failure has stalled a turn. Turns running in this process are skipped.
   *
   * Each turn is normalized in its own transaction. If storage fails partway, the turns not yet
   * handled stay stalled and the retry timer tries again; the pass is safe to repeat.
   */
  recover(): RecoveryReport {
    if (!this.#jobRecovery) return {resumed:[],interrupted:[]};
    const resumed: TurnId[] = [];
    const interrupted: TurnId[] = [];
    let candidates: TurnRecord[];
    try {
      candidates = this.#turns.listByStates(["queued", "preparing", "calling_model", "running_tools"]);
    } catch (error) {
      if (!this.#reportFailure(null, error) && !(error instanceof AuditUnavailable)) throw error;
      this.#scheduleStallRetry();
      return { resumed, interrupted };
    }
    for (const turn of candidates) {
      if (this.#active.has(turn.id) || this.#ready.includes(turn.id)) continue;
      try {
        const job = this.#jobs?.forTurn(turn.id);
        if (job?.status === "cancelled") { this.#interruptByUser(turn, ""); interrupted.push(turn.id); continue; }
        if (!this.#claimJob(turn)) { continue; }
        const outcome = this.#recoverTurn(turn);
        this.#stalled.delete(turn.id);
        if (outcome === "resumed") {
          resumed.push(turn.id);
          this.#ready.push(turn.id);
        } else if (outcome === "interrupted") {
          interrupted.push(turn.id);
        }
      } catch (error) {
        if (!this.#reportFailure(turn.id, error) && !(error instanceof AuditUnavailable)) throw error;
        this.#stalled.add(turn.id);
      }
    }
    if (this.#stalled.size > 0) this.#scheduleStallRetry();
    else this.#cancelStallTimer();
    this.#pump();
    return { resumed, interrupted };
  }

  /** Normalize one unfinished turn. Sets are only updated by the caller, after this commits. */
  #recoverTurn(turn: TurnRecord): "resumed" | "interrupted" | "ended" {
    if (this.#abortRequested.has(turn.id)) {
      this.#interruptByUser(turn, "");
      this.#abortRequested.delete(turn.id);
      return "ended";
    }
    switch (turn.state) {
      case "queued":
      case "preparing":
        return "resumed";
      case "calling_model":
        // Nothing from an unfinished model call was saved, so calling again can't duplicate anything.
        this.#commit(turn, "calling_model", { reason: "recovered: calling the model again" });
        return "resumed";
      case "running_tools": {
        const now = this.#now();
        const calls = this.#turns.toolCallsForStep(turn.id, turn.step);
        const cutOff = calls.filter((call) => call.status === "running" && !isSafeToRerun(call.effect) && !(call.name === "task" && this.#jobs?.forTurn(turn.id) && this.#jobs.delegation(call.id)?.state !== "cancelled"));
        if (cutOff.length > 0) {
          this.#commit(turn, "interrupted", {
            reason: RESTART_INTERRUPT_REASON,
            error: `${RESTART_INTERRUPT_REASON}. ${cutOff.map((call) => call.name).join(", ")} may have partly run and won't be run again automatically.`,
            endedAt: now,
            with: () => {
              for (const call of calls) {
                if (call.status !== "running") continue;
                this.#turns.updateToolCall(call.id, isSafeToRerun(call.effect) ? { status: "pending" } : { status: "interrupted" });
              }
            },
          });
          return "interrupted";
        }
        this.#commit(turn, "running_tools", {
          reason: "recovered: re-running read-only and idempotent calls",
          with: () => {
            for (const call of calls) if (call.status === "running") this.#turns.updateToolCall(call.id, { status: "pending" });
          },
        });
        return "resumed";
      }
      default:
        return "ended";
    }
  }

  /** Resolves once no turn is running. */
  async whenIdle(): Promise<void> {
    while (this.#active.size > 0 || this.#manualCompactions.size > 0 || this.#observations.size > 0) await Promise.all([...this.#active.values()].map((active) => active.done).concat([...this.#manualCompactions.values()].map((active) => active.done), [...this.#observations]));
  }

  /** User-requested compaction reserves an idle session and reuses automatic compaction's validation. */
  async compactSession(sessionId: SessionId): Promise<Result<{ compacted: boolean }, EngineError>> {
    if (this.#closing || this.#dataMaintenance) return err({ kind: "unavailable", message: this.#dataMaintenance ? "The Core is paused for data maintenance" : "The Core is shutting down" });
    const session = this.#sessions.get(sessionId);
    if (!session) return err({ kind: "not_found", message: `No session ${sessionId}` });
    if (!this.#compaction) return err({ kind: "unavailable", message: "No summarize model is configured." });
    if (this.#manualCompactions.has(sessionId) || this.#turns.listTurns(sessionId).some((turn) => this.#holds(turn)) || this.#checkpoints?.restoring(sessionId)) return err({ kind: "conflict", message: "Wait for this session\'s turn and review to finish before compacting." });
    const turn = this.#turns.listTurns(sessionId).sort((a, b) => b.ordinal - a.ordinal)[0];
    if (!turn) return ok({ compacted: false });
    const controller = new AbortController();
    let release!: () => void;
    const done = new Promise<void>((resolve) => { release = resolve; });
    this.#manualCompactions.set(sessionId, { controller, done });
    const timeout = setTimeout(() => controller.abort(), 60_000);
    let onAbort!: () => void;
    const aborted = new Promise<"cancelled">((resolve) => { onAbort = () => resolve("cancelled"); controller.signal.addEventListener("abort", onAbort, { once: true }); });
    const operation = (async (): Promise<Result<{ compacted: boolean }, EngineError>> => {
      try {
        const messages = await this.#modelHistory(sessionId);
        if (controller.signal.aborted) return ok({ compacted: false });
        const agent = this.agents.resolve(session.agent);
        const effectiveModel = session.model ?? this.#routing?.current?.(sessionId) ?? null;
        const prompt = this.#buildPrompt({ sessionId, turnId: turn.id, step: turn.step, agent, model: effectiveModel, history: this.#turns.history(sessionId), tools: [] });
        const request: ModelRequest = { sessionId, turnId: turn.id, step: turn.step, system: prompt.system, systemTurn: prompt.turn, messages, tools: [], ...(effectiveModel === null ? {} : { model: effectiveModel }), ...(session.effort === null ? {} : { effort: session.effort }) };
        const compacted = await this.#compactConversation(turn, request, controller.signal);
        if (!controller.signal.aborted) this.#events.emit({ type: "session.updated", data: { sessionId } });
        return ok({ compacted });
      } catch (error) { return err({ kind: "unavailable", message: error instanceof Error ? error.message : "Compaction could not finish." }); }
    })();
    let grace: ReturnType<typeof setImmediate> | undefined;
    try {
      const outcome = await Promise.race([operation, aborted]);
      if (outcome !== "cancelled") return outcome;
      // Let cooperative cancellation record its receipt; a stuck callback cannot hold the session.
      return await Promise.race([operation, new Promise<Result<{ compacted: boolean }, EngineError>>((resolve) => { grace = setImmediate(() => resolve(ok({ compacted: false }))); })]);
    } finally {
      if (grace) clearImmediate(grace);
      clearTimeout(timeout); controller.signal.removeEventListener("abort", onAbort);
      this.#manualCompactions.delete(sessionId); release();
    }
  }

  /** Stop accepting work and stop running turns without marking them interrupted, so recovery picks them up. */
  async close(): Promise<void> {
    this.#closing = true;
    if (this.#jobTimer) clearInterval(this.#jobTimer);
    this.#cancelStallTimer();
    this.#titleAbort.abort();
    for (const compacting of this.#manualCompactions.values()) compacting.controller.abort(new TurnAbort("shutdown"));
    for (const active of this.#active.values()) active.controller.abort(new TurnAbort("shutdown"));
    await this.whenIdle();
    await this.whenTitled();
    for (const [id, lease] of this.#jobLeases) this.#jobs?.release(`turn:${id}`,lease,this.#clock());
    this.#jobLeases.clear();
  }

  /**
   * Retry recovery while a storage failure has stalled a turn. The delay doubles on every
   * attempt (to STALL_RETRY_MAX_MS) and only resets when a turn saves real progress, so a
   * disk that keeps failing can't make the Core call the model over and over. No timer runs
   * when nothing is stalled.
   */
  #scheduleStallRetry(): void {
    if (this.#closing || this.#stallTimer) return;
    const delay = this.#stallDelayMs;
    this.#stallDelayMs = Math.min(this.#stallDelayMs * 2, STALL_RETRY_MAX_MS);
    this.#stallTimer = setTimeout(() => {
      this.#stallTimer = undefined;
      if (this.#stalled.size > 0) this.recover();
    }, delay);
    this.#stallTimer.unref();
  }

  #cancelStallTimer(): void {
    if (this.#stallTimer) clearTimeout(this.#stallTimer);
    this.#stallTimer = undefined;
  }

  /** A turn saved a step's results or settled: storage works, so the next stall starts the backoff over. */
  #noteProgress(): void {
    this.#stallDelayMs = this.#stallRetryFirstMs;
  }

  // ── Scheduler ─────────────────────────────────────────────────────────────────

  #assertJob(id: TurnId): void {
    const job = this.#jobs?.forTurn(id);
    if (job) {
      const lease = this.#jobLeases.get(id);
      if (!lease) throw new JobFenceError("Turn has no current durable worker");
      this.#jobs!.assertLease(job.id,lease,this.#clock());
    }
  }

  #claimJob(turn: TurnRecord): boolean {
    const job = this.#jobs?.forTurn(turn.id);
    if (!job) return true;
    if (this.#jobLeases.has(turn.id)) { this.#jobs!.assertLease(job.id,this.#jobLeases.get(turn.id)!,this.#clock()); return true; }
    if (job.status === "cancelled" || job.status === "completed" || job.status === "failed" || job.status === "blocked") return false;
    const lease = this.#jobs!.claim(job.id,this.#jobOwner,this.#clock(),15_000,this.#sessions.get(turn.sessionId)?.parent !== null);
    if (!lease) return false;
    this.#jobLeases.set(turn.id,lease); return true;
  }

  #tickJobs(): void {
    if (this.#closing) return;
    for (const [id,lease] of this.#jobLeases) {
      try { this.#jobs!.heartbeat(`turn:${id}`,lease,this.#clock()); }
      catch (error) { if (error instanceof JobFenceError) this.#active.get(id)?.controller.abort(new TurnAbort("shutdown")); else this.#reportFailure(id,error); }
    }
    this.recover();
  }

  #pump(): void {
    if (this.#closing || this.#dataMaintenance) return;
    try {
      for (let index = 0; index < this.#ready.length; ) {
        const id = this.#ready[index];
        const turn = id === undefined ? undefined : this.#turns.getTurn(id);
        if (!turn || !holdsSession(turn.state) || turn.state === "awaiting_user" || turn.state === "awaiting_review") {
          this.#ready.splice(index, 1);
          continue;
        }
        // A subagent's turn doesn't count against the cap: its parent turn holds a slot while it
        // waits for it, and subagents can't start subagents, so this can't deadlock or grow past
        // one child per running parent.
        const child = (this.#sessions.get(turn.sessionId)?.parent ?? null) !== null;
        const full = [...this.#active.values()].filter((active) => !active.child).length >= this.#limits.maxConcurrentSessions;
        if ((full && !child) || this.#sessionHasActiveTurn(turn.sessionId) || !this.#isHeadOfSession(turn)) {
          index += 1;
          continue;
        }
        if (!this.#claimJob(turn)) { index += 1; continue; }
        this.#ready.splice(index, 1);
        this.#start(turn.id, turn.sessionId, child);
      }
    } catch (error) {
      this.#reportFailure(null, error);
    }
  }

  #start(turnId: TurnId, sessionId: SessionId, child = false): void {
    const active: Active = { controller: new AbortController(), sessionId, child, done: Promise.resolve() };
    this.#active.set(turnId, active);
    // Start on the next microtask, so the caller (for example a submit request) sees the turn as it was queued.
    active.done = Promise.resolve()
      .then(() => this.#drive(turnId, active.controller.signal))
      .catch((error: unknown) => this.#onDriveError(turnId, active.controller, error))
      .finally(() => {
        const lease = this.#jobLeases.get(turnId);
        if (lease) this.#jobs?.release(`turn:${turnId}`,lease,this.#clock());
        this.#jobLeases.delete(turnId);
        this.#active.delete(turnId);
        this.#toolAdmissions.delete(turnId);
        const turn = this.#turns.getTurn(turnId);
        if (!turn || turn.state === "completed" || turn.state === "failed") this.#agentDefinitions.delete(turnId);
        this.#pump();
      });
  }

  #sessionHasActiveTurn(sessionId: SessionId): boolean {
    for (const active of this.#active.values()) if (active.sessionId === sessionId) return true;
    return false;
  }

  #isHeadOfSession(turn: TurnRecord): boolean {
    return this.#turns.listTurns(turn.sessionId).find((candidate) => this.#holds(candidate))?.id === turn.id;
  }

  /**
   * Whether the turn keeps later turns in its session waiting. Besides the working and waiting
   * states, a turn interrupted by a crash while a side-effect call was running holds the session
   * until the user resumes or dismisses it, so no later turn builds on a side effect nobody has checked.
   */
  #holds(turn: TurnRecord): boolean {
    return holdsSession(turn.state) || (turn.state === "interrupted" && this.#hasUnreviewedCutOff(turn));
  }

  #hasUnreviewedCutOff(turn: TurnRecord): boolean {
    return this.#turns.toolCallsForStep(turn.id, turn.step).some((call) => call.status === "interrupted" && call.output === null);
  }

  /** Close a crash-interrupted step without resuming: the cut-off calls get a result and the step is paired. */
  #dismissCutOff(turn: TurnRecord): TurnRecord {
    const now = this.#now();
    const updated: { readonly id: string; readonly name: string; readonly status: ToolCallStatus }[] = [];
    this.#tx(() => {
      for (const call of this.#turns.toolCallsForStep(turn.id, turn.step)) {
        if (call.status === "interrupted" && call.output === null) {
          this.#turns.updateToolCall(call.id, { status: "interrupted", output: CRASH_REPAIR_CONTENT, isError: true, endedAt: now });
          updated.push({ id: call.id, name: call.name, status: "interrupted" });
        } else if (!FINAL_CALL_STATUSES.has(call.status)) {
          this.#turns.updateToolCall(call.id, { status: "aborted", output: "aborted by user before it ran", isError: true, endedAt: now });
          updated.push({ id: call.id, name: call.name, status: "aborted" });
        }
      }
      if (this.#stepIsOpen(turn)) this.#append(turn, this.#resultsMessage(turn), now);
      this.#append(turn, interruptMarker(), now);
      this.#refreshSessionStatus(turn.sessionId, now);
    });
    for (const call of updated) this.#emitToolCall(turn, call.id, call.name, call.status);
    this.#notice(turn, "cut_off_dismissed", "The interrupted turn was dismissed without resuming; later turns in the session can run");
    return this.#mustGet(turn.id);
  }

  #unready(turnId: TurnId): void {
    const index = this.#ready.indexOf(turnId);
    if (index >= 0) this.#ready.splice(index, 1);
  }

  // ── The turn loop ─────────────────────────────────────────────────────────────

  async #drive(turnId: TurnId, signal: AbortSignal): Promise<void> {
    const counters: StepCounters = { maxTokensRecoveries: 0, overflowRecoveryAttempted: false };
    // Only the tool boundary writes this unsteered part after saved results. Recover it once per drive.
    if (this.#decisions && !this.#loopAdvised.has(turnId) && this.#mustGet(turnId).step > 0 &&
        this.#turns.turnMessages(turnId).some(message => message.role === "user" && message.content[0]?.type === "tool-result" &&
          message.content.some(part => part.type === "text" && !part.steerId && part.text === ADVISORY_LOOP_WARNING))) {
      this.#loopAdvised.add(turnId);
    }
    for (;;) {
      const turn = this.#mustGet(turnId);
      if (signal.aborted) {
        if (isUserAbort(signal) && holdsSession(turn.state) && turn.state !== "awaiting_review") this.#interruptByUser(turn, "");
        return;
      }
      let outcome: StepOutcome;
      switch (turn.state) {
        case "queued":
          this.#commit(turn, "preparing", { reason: "started" });
          outcome = "continue";
          break;
        case "preparing":
          outcome = await this.#prepare(turn, signal);
          break;
        case "calling_model": {
          const clock: StepClock = { began: performance.now(), providerMs: null, skip: false };
          outcome = await this.#modelStep(turn, signal, counters, clock);
          this.#reportModelStep(turn, clock, signal);
          break;
        }
        case "running_tools":
          outcome = await this.#toolStep(turn, signal);
          break;
        case "awaiting_user":
        case "awaiting_review":
        case "completed":
        case "failed":
        case "interrupted":
          outcome = "stop";
          break;
        default: {
          const _exhaustive: never = turn.state;
          return _exhaustive;
        }
      }
      if (outcome === "stop") return;
    }
  }

  async #prepare(turn: TurnRecord, signal: AbortSignal): Promise<StepOutcome> {
    const needsPrompt = this.#turns.turnMessages(turn.id).length === 0;
    if (this.#stepIsOpen(turn)) {
      this.#commit(turn, "running_tools", { reason: "finishing the saved tool calls" });
      return "continue";
    }
    // UserPromptSubmit hooks run before the prompt first reaches the model (R5.3): a block sends
    // the model the hook's reason instead of the prompt. Then the hooks' reminders (agent
    // actions, SessionStart output) ride along with it.
    const verdict: PromptVerdict = needsPrompt ? await this.#promptHooks(turn, signal) : { decision: "continue" };
    const reminders = await this.#takeReminders(turn.sessionId, signal);
    // The turn loop handles the abort.
    if (signal.aborted) return "continue";
    const now = this.#now();
    const step = turn.step + 1;
    const context = verdict.decision === "continue" ? verdict.context : undefined;
    const hookParts: ContentPart[] = [...(context ? [context] : []), ...reminders].map((injection) => ({ type: "text", text: hookReminder(injection.text) }));
    this.#setCause(turn.id, step, [...(verdict.decision === "block" ? [verdict.cause] : []), ...(context ? [context.cause] : []), ...reminders.map((reminder) => reminder.cause)]);
    this.#commit(turn, "calling_model", {
      step,
      ...(verdict.decision === "block" ? { reason: "prompt blocked by a UserPromptSubmit hook" } : {}),
      with: () => {
        // Steering sent before the first model call rides along with the prompt.
        const steered = this.#injectSteers(turn, step, now);
        const rejected = needsPrompt ? this.#rejectedNote(turn) : null;
        const note: ContentPart[] = rejected ? [{ type: "text", text: rejected }] : [];
        const prompt: ContentPart[] = verdict.decision === "block" ? [{ type: "text", text: hookBlockedPrompt(verdict.reason) }] : [{ type: "text", text: turn.prompt }, ...turn.attachments];
        if (needsPrompt) this.#append(turn, { role: "user", content: [...prompt, ...note, ...steered, ...hookParts] }, now);
        else if (steered.length > 0 || hookParts.length > 0) this.#append(turn, { role: "user", content: [...steered, ...hookParts] }, now);
      },
    });
    return "continue";
  }

  /** The UserPromptSubmit step. A hooks engine that throws lets the prompt through. */
  async #promptHooks(turn: TurnRecord, signal: AbortSignal): Promise<PromptVerdict> {
    try {
      return (await this.#hooks.userPromptSubmit?.({ sessionId: turn.sessionId, turnId: turn.id, prompt: turn.prompt }, signal)) ?? { decision: "continue" };
    } catch {
      return { decision: "continue" };
    }
  }

  /** The Stop step, when the model gave its final answer. A hooks engine that throws lets the turn end. */
  async #stopHooks(turn: TurnRecord, signal: AbortSignal): Promise<StopVerdict> {
    try {
      return (await this.#hooks.stop?.({ sessionId: turn.sessionId, turnId: turn.id, cause: this.#causeOf(turn.id, turn.step) }, signal)) ?? { decision: "stop" };
    } catch {
      return { decision: "stop" };
    }
  }

  /** The PreCompact step (R5.1): before the engine compacts the session's history. Never throws. */
  async #preCompact(turn: TurnRecord, signal: AbortSignal): Promise<void> {
    try {
      await this.#hooks.preCompact?.({ sessionId: turn.sessionId, turnId: turn.id }, signal);
    } catch {
      // Compaction goes on without them.
    }
  }

  /**
   * The pending steering messages as text parts, marked injected at `step`. Call inside the
   * transaction that appends them; their events go out once it commits.
   */
  #injectSteers(turn: TurnRecord, step: number, now: string): ContentPart[] {
    const pending = this.#turns.steersForTurn(turn.id).filter((steer) => steer.status === "pending");
    const parts: ContentPart[] = [];
    for (const steer of pending) {
      if (!this.#turns.settleSteer({ id: steer.id, status: "injected", step, at: now })) continue;
      parts.push({ type: "text", text: steer.text, steerId: steer.id });
      this.#pendingSteerEvents.push({ ...steer, status: "injected", step, updatedAt: now });
    }
    if (parts.length > 0) this.#guards.get(turn.id)?.userSpoke();
    return parts;
  }

  /** The tools a model call offers for an agent (a tool whose calls may be read-only is offered to read-only agents too). */
  #currentTools(): ToolSet {
    const from = this.#toolSource?.tools();
    if (this.#toolSet && this.#toolSet.from === from) return this.#toolSet;
    // Static tools first, in their order (the prompt's tool list stays cache-stable), then the source's.
    const map = new Map<string, Tool>(this.#staticTools.map((tool) => [tool.name, tool]));
    for (const tool of from ?? []) if (!map.has(tool.name)) map.set(tool.name, tool);
    const specs = [...map.values()].map(({ name, description, inputSchema }) => ({ name, description, inputSchema }));
    this.#toolSet = { from, map, specs };
    return this.#toolSet;
  }

  /** Every tool by name: the static ones and the source's current ones. */
  get #tools(): ReadonlyMap<string, Tool> {
    return this.#currentTools().map;
  }

  get #toolSpecs(): readonly ToolSpec[] {
    return this.#currentTools().specs;
  }

  #offeredTools(agent: AgentDefinition): ToolSpec[] {
    return this.#toolSpecs.filter((spec) => {
      const tool = this.#tools.get(spec.name);
      return tool !== undefined && agentAllows(agent, tool.effectFor !== undefined ? "read-only" : tool.effect, spec.name, tool.ownerAgent, tool.ownerIdentity, tool.mcpServer);
    }).map(spec => {
      if (spec.name !== "task") return spec;
      const custom = this.agents.list().filter(agent => !agent.builtIn).map(agent => `${agent.name}: ${agent.description}`).join("\n");
      return custom ? { ...spec, description: `${spec.description}\nAdmitted custom agents:\n${custom}` } : spec;
    });
  }

  /** Build a model call's system prompt (R4) and keep its sections for `promptContext`. */
  async #protectedState(sessionId: SessionId) {
    const extra = await this.#compaction?.protectedContext?.(sessionId) ?? {};
    const session = this.#sessions.get(sessionId);
    if (!session) throw new Error("The session is no longer available.");
    return captureCompactionState({ session, ...(this.#compaction?.workspace === undefined ? {} : { workspace: this.#compaction.workspace }), turns: this.#turns, todos: this.#todos?.get(sessionId)?.items ?? [], extra, artifactIds: this.#compaction?.artifactIds?.(sessionId) ?? [], actions: (name, args) => { try { return this.#tools.get(name)?.permissions?.(args) ?? []; } catch { return []; } } });
  }

  async #modelHistory(sessionId: SessionId): Promise<HistoryMessage[]> {
    if (!this.#compaction) return this.#turns.history(sessionId);
    try { return currentCompactionHistory(this.#compaction.store, sessionId, await this.#protectedState(sessionId)); }
    catch { return this.#turns.history(sessionId); }
  }

  #observeCompaction(turn: TurnRecord, signal: AbortSignal): ReturnType<typeof createDecisionOperation> | undefined {
    let operation: ReturnType<typeof createDecisionOperation> | undefined;
    try {
      if (!this.#decisions) return;
      const redact = (text: string) => this.#redactor.redact(text).text;
      // Leave room for IDs and byte counts even when JSON doubles every quote in an excerpt.
      const tools = this.#turns.recentToolExchanges(turn.sessionId).map(call => ({
        id: createHash("sha256").update(call.id).digest("hex").slice(0, 24),
        tool: redact(call.name).replace(/[\u0000-\u001f]/g, " ").slice(0, 60),
        input: JSON.stringify(redactDecisionSource(call.args, redact)).slice(0, 135),
        outputBytes: call.outputBytes,
      }));
      if (!tools.length) return;
      operation = createDecisionOperation(this.#decisions, signal);
      const questions = Object.fromEntries(tools.map(({ id }) => [id, { type: "yesno" as const, instructions: `Should tool exchange ${id} be retained? Observation only.` }]));
      const fallback = Object.fromEntries(tools.map(({ id }) => [id, true]));
      const eligible = Object.fromEntries(tools.map(({ id }) => [id, [true, false]]));
      const pending = operation.advise({ point: "compaction_keep", state: { tools }, questions }, { ...this.#adviceOwner(turn, signal), isCurrent: () => !signal.aborted, fallback, eligible }).then(() => {}, () => {}).finally(() => this.#observations.delete(pending));
      this.#observations.add(pending);
      return operation;
    } catch { operation?.close(); return; }
  }

  async #compactConversation(turn: TurnRecord, request: ModelRequest, signal: AbortSignal): Promise<boolean> {
    if (!this.#compaction || signal.aborted) return false;
    const operation = this.#observeCompaction(turn, signal);
    try { return await compactConversation({ options: this.#compaction, turns: this.#turns, turn, request, signal, before: async () => {
      if (signal.aborted) return;
      await this.#preCompact(turn, signal);
      if (signal.aborted) return;
      const reminders = await this.#takeReminders(turn.sessionId, signal);
      if (!signal.aborted && reminders.length > 0) {
        this.#setCause(turn.id, turn.step, [this.#causeOf(turn.id, turn.step), ...reminders.map((reminder) => reminder.cause)]);
        const now = this.#now();
        this.#tx(() => this.#append(turn, { role: "user", content: reminders.map((reminder) => ({ type: "text" as const, text: hookReminder(reminder.text) })) }, now));
      }
    }, protectedState: () => this.#protectedState(turn.sessionId), at: () => this.#now() }); }
    finally { operation?.close(); }
  }

  #recordBudget(turn: TurnRecord, request: ModelRequest): void {
    if (!this.#contextBudget && !this.#compaction) return;
    const context = this.#promptContexts.get(turn.sessionId);
    if (!context) return;
    const selected = request.model ?? turn.model;
    const limits = this.#contextBudget?.(selected) ?? { model: selected, window: null, expectedOutputTokens: 0 };
    this.#promptContexts.set(turn.sessionId, { ...context, budget: { model: limits.model, inputTokens: estimateRequestTokens(request), window: limits.window, expectedOutputTokens: limits.expectedOutputTokens, thresholdTokens: limits.window === null ? null : Math.ceil(limits.window * 0.85) } });
    this.#events.emit({ type: "session.context", data: { sessionId: turn.sessionId } });
  }

  /** Use admitted steering for both preview contributors and actual request preparation. */
  #promptInput(input: { readonly sessionId: SessionId; readonly turnId: TurnId; readonly agent: AgentDefinition; readonly model: string | null; readonly history: readonly HistoryMessage[]; readonly tools: readonly ToolSpec[] }): PromptInput {
    return { sessionId: input.sessionId, turnId: input.turnId, agent: input.agent, model: input.model, prompt: this.#turns.admittedPrompt(input.turnId) ?? "", ...this.#fileSet(input.history), tools: new Set(input.tools.map(tool => tool.name)) };
  }

  #buildPrompt(input: { readonly sessionId: SessionId; readonly turnId: TurnId; readonly step: number; readonly agent: AgentDefinition; readonly model: string | null; readonly history: readonly HistoryMessage[]; readonly tools: readonly ToolSpec[] }): AssembledPrompt {
    const built = this.#prompt.build(this.#promptInput(input));
    this.#promptContexts.delete(input.sessionId);
    this.#promptContexts.set(input.sessionId, promptContext({ sessionId: input.sessionId, turnId: input.turnId, step: input.step, at: new Date(this.#clock()).toISOString(), prompt: built }));
    const oldest = this.#promptContexts.keys().next();
    if (this.#promptContexts.size > PROMPT_CONTEXTS_KEPT && !oldest.done) this.#promptContexts.delete(oldest.value);
    return built;
  }

  /**
   * The session's file set for steering (design: "Which steering is included in a turn"): the
   * files referenced with `#File` (and folders with `#Folder`) in the session's messages, and the
   * files its tool calls read or wrote, as the tools' permission actions name them, most recent
   * last. The IDE doesn't send its active or open editor files yet.
   */
  #fileSet(history: readonly HistoryMessage[]): { readonly files: string[]; readonly folders: string[] } {
    const files = new Set<string>();
    const folders = new Set<string>();
    const add = (set: Set<string>, entry: string) => {
      set.delete(entry);
      set.add(entry);
    };
    for (const message of history) {
      for (const part of message.content) {
        if (part.type === "reference") {
          if (part.kind === "file") add(files, part.source);
          else if (part.kind === "folder") add(folders, part.source);
          continue;
        }
        if (part.type !== "tool-call") continue;
        let actions: readonly ToolAction[] | undefined;
        try {
          actions = this.#tools.get(part.name)?.permissions?.(part.args);
        } catch {
          continue;
        }
        for (const action of actions ?? []) {
          if (action.kind === "read" || action.kind === "write") add(files, action.cwd !== undefined && !isAbsolute(action.target) ? join(action.cwd, action.target) : action.target);
        }
      }
    }
    return { files: [...files].slice(-FILE_SET_LIMIT), folders: [...folders].slice(-FILE_SET_LIMIT) };
  }

  #hasPendingSteers(turn: TurnRecord): boolean {
    return this.#turns.steersForTurn(turn.id).some((steer) => steer.status === "pending");
  }

  #reportModelStep(turn: TurnRecord, clock: StepClock, signal: AbortSignal): void {
    const report = this.#onModelStep;
    if (!report || clock.providerMs === null || clock.skip || signal.aborted) return;
    const totalMs = performance.now() - clock.began;
    try {
      report({ sessionId: turn.sessionId, turnId: turn.id, step: turn.step, totalMs, providerMs: clock.providerMs, overheadMs: Math.max(0, totalMs - clock.providerMs) });
    } catch {
      // Timing is best effort; it never changes the turn.
    }
  }

  async #modelStep(turn: TurnRecord, signal: AbortSignal, counters: StepCounters, clock: StepClock): Promise<StepOutcome> {
    const model = this.#model;
    if (!model) {
      this.#fail(turn, "No model provider is configured", "");
      return "stop";
    }
    if (turn.step > this.#limits.maxSteps) {
      this.#fail(turn, `The turn reached its limit of ${this.#limits.maxSteps} model calls`, "");
      return "stop";
    }
    const { messages, receipt } = repairToolCallPairs(await this.#modelHistory(turn.sessionId), { forProvider: true });
    if (!isEmptyReceipt(receipt)) this.#notice(turn, "history_repaired", receiptMessage(receipt));
    const definition = this.#agentForTurn(turn);
    const prepare = (model: string): ModelRequest => {
      const tools = this.#offeredTools(definition);
      const built = this.#prompt.build(this.#promptInput({ sessionId: turn.sessionId, turnId: turn.id, agent: definition, model, history: this.#turns.history(turn.sessionId), tools }));
      return { sessionId: turn.sessionId, turnId: turn.id, step: turn.step, model, system: built.system, ...(built.turn ? { systemTurn: built.turn } : {}), messages, tools, ...(turn.effort === null ? {} : { effort: turn.effort }) };
    };
    let effectiveModel = turn.model;
    try {
      if (this.#routing) effectiveModel = await this.#routing.select({ turn, messages, prepare, ...(turn.role !== undefined ? { agentRole: turn.role } : definition.toolTags === undefined ? {} : { agentRole: definition.role ?? null }) }, signal);
    } catch (error) {
      if (!signal.aborted) throw error;
    }
    if (signal.aborted) { if (isUserAbort(signal)) this.#interruptByUser(turn, ""); return "stop"; }
    const agent = this.#agentForTurn(turn);
    // A tool whose calls may be read-only (the `task` tool with a read-only subagent) is offered too; each call is checked on its own.
    const tools = this.#offeredTools(agent);
    const prompt = this.#buildPrompt({ sessionId: turn.sessionId, turnId: turn.id, step: turn.step, agent, model: effectiveModel, history: this.#turns.history(turn.sessionId), tools });
    let memoryIdentity=prompt.memoryIdentity,memoryApplied=prompt.memoryApplied;
    let request: ModelRequest = {
      sessionId: turn.sessionId,
      turnId: turn.id,
      step: turn.step,
      system: prompt.system,
      ...(prompt.turn === "" ? {} : { systemTurn: prompt.turn }),
      messages,
      tools,
      ...(effectiveModel === null ? {} : { model: effectiveModel }),
      ...(turn.effort === null ? {} : { effort: turn.effort }),
    };

    const limits = this.#contextBudget?.(effectiveModel);
    if (this.#compaction && limits && shouldCompact(estimateRequestTokens(request), limits)) {
      await this.#compactConversation(turn, request, signal);
      if (signal.aborted) { if (isUserAbort(signal)) this.#interruptByUser(turn, ""); return "stop"; }
      const refreshed = this.#buildPrompt({ sessionId: turn.sessionId, turnId: turn.id, step: turn.step, agent, model: effectiveModel, history: this.#turns.history(turn.sessionId), tools });
      memoryIdentity=refreshed.memoryIdentity;memoryApplied=refreshed.memoryApplied;
      request = { ...request, system: refreshed.system, systemTurn: refreshed.turn, messages: repairToolCallPairs(await this.#modelHistory(turn.sessionId), { forProvider: true }).messages };
    }
    // Compaction and fresh-state capture may await model or filesystem work. A steer
    // received there belongs to this provider boundary, before it can propose tools.
    while (this.#hasPendingSteers(turn) && !signal.aborted) {
      const now = this.#now();
      this.#tx(() => {
        const steers = this.#injectSteers(turn, turn.step, now);
        if (steers.length > 0) this.#append(turn, { role: "user", content: steers }, now);
      });
      const refreshed = this.#buildPrompt({ sessionId: turn.sessionId, turnId: turn.id, step: turn.step, agent, model: effectiveModel, history: this.#turns.history(turn.sessionId), tools });
      memoryIdentity=refreshed.memoryIdentity;memoryApplied=refreshed.memoryApplied;
      request = { ...request, system: refreshed.system, systemTurn: refreshed.turn, messages: repairToolCallPairs(await this.#modelHistory(turn.sessionId), { forProvider: true }).messages };
    }
    if (signal.aborted) { if (isUserAbort(signal)) this.#interruptByUser(turn, ""); return "stop"; }
    let prepared: AssembledPrompt;
    for (;;) {
      const history = this.#turns.history(turn.sessionId);
      const promptInput = this.#promptInput({ sessionId: turn.sessionId, turnId: turn.id, agent, model: effectiveModel, history, tools });
      const step = turn.step;
      const userMessage = this.#turns.storedMessages(turn.sessionId).findLast(message => message.turnId === turn.id && message.message.role === "user");
      prepared = await this.#prompt.prepare(promptInput, {
        signal, messageId: userMessage ? `${userMessage.turnId}:${userMessage.ordinal}` : null,
        isCurrent: () => {
          const current = this.#turns.getTurn(turn.id);
          const live = this.#promptInput({ sessionId: turn.sessionId, turnId: turn.id, agent, model: effectiveModel, history: this.#turns.history(turn.sessionId), tools });
          return !signal.aborted && current?.state === "calling_model" && current.step === step && live.prompt === promptInput.prompt && JSON.stringify([live.files, live.folders]) === JSON.stringify([promptInput.files, promptInput.folders]);
        },
      });
      if (signal.aborted) { prepared.discard?.(); if (isUserAbort(signal)) this.#interruptByUser(turn, ""); return "stop"; }
      if (!this.#hasPendingSteers(turn)) break;
      prepared.discard?.();
      const now = this.#now();
      this.#tx(() => { const steers = this.#injectSteers(turn, turn.step, now); if (steers.length > 0) this.#append(turn, { role: "user", content: steers }, now); });
      request = { ...request, messages: repairToolCallPairs(await this.#modelHistory(turn.sessionId), { forProvider: true }).messages };
    }
    memoryIdentity = prepared.memoryIdentity; memoryApplied = prepared.memoryApplied;
    request = { ...request, system: prepared.system, systemTurn: prepared.turn };
    this.#promptContexts.set(turn.sessionId, promptContext({ sessionId: turn.sessionId, turnId: turn.id, step: turn.step, at: new Date(this.#clock()).toISOString(), prompt: prepared }));
    try { await this.#routing?.preflight?.(request, signal); }
    catch (error) { prepared.discard?.(); throw error; }
    this.#recordBudget(turn, request);

    // Repeating text cuts the stream off (the loop guards, R2.7), without aborting the turn.
    const guard = this.#guardFor(turn);
    const cutOff = new AbortController();
    const streamSignal = AbortSignal.any([signal, cutOff.signal]);
    const assertPromptCurrent = () => {
      if (prepared.assertCurrent) {
        // prepare() revalidates the live prompt, including its memory identity.
        prepared.assertCurrent();
      } else {
        this.#prompt.assertMemoryCurrent(this.#promptInput({ sessionId: turn.sessionId, turnId: turn.id, agent, model: effectiveModel, history: this.#turns.history(turn.sessionId), tools }), memoryIdentity);
      }
    };
    let textVerdict: GuardVerdict = { kind: "ok" };
    let step: StepResult;
    const providerStarted = performance.now();
    let dispatched = false;
    try {
      step = await withProviderErrorRetry({
        issue: () => {
          assertPromptCurrent();
          return streamModelStep({
            model,
            request,
            beforeDispatch: assertPromptCurrent,
            onStarted: () => { dispatched = true; memoryApplied?.(); },
            signal: streamSignal,
            timeouts: this.#timeouts,
            onText: (text) => {
              this.#events.emit({ type: "turn.delta", data: { sessionId: turn.sessionId, turnId: turn.id, step: turn.step, text } });
              if (textVerdict.kind !== "ok") return;
              textVerdict = guard.text(text);
              if (textVerdict.kind !== "ok") cutOff.abort();
            },
            onReasoning: (text) => this.#events.emit({ type: "turn.reasoning", data: { sessionId: turn.sessionId, turnId: turn.id, step: turn.step, text } }),
          });
        },
        signal,
        onRetry: ({ attempt, maxRetries, delayMs, error }) =>
          this.#notice(turn, "provider_error_retry", `Provider error (${error.message}); retrying (attempt ${attempt}/${maxRetries})`, { attempt, maxRetries, delayMs }),
        ...(this.#delay ? { delay: this.#delay } : {}),
      });
    } catch (error) {
      if (!dispatched) prepared.discard?.();
      if (!signal.aborted && !cutOff.signal.aborted) throw error;
      step = { kind: "aborted", text: "", reasoning: [] };
    }
    clock.providerMs = performance.now() - providerStarted;

    if (textVerdict.kind !== "ok" && !signal.aborted) return this.#afterRepeatedText(turn, textVerdict, guard, this.#spoken(step.text, step.reasoning));
    if (step.kind === "aborted") {
      if (isUserAbort(signal)) this.#interruptByUser(turn, step.text, step.reasoning);
      return "stop";
    }
    if (step.kind === "errored" && signal.aborted) {
      // The stream failed because it was being aborted.
      if (isUserAbort(signal)) this.#interruptByUser(turn, step.text, step.reasoning);
      return "stop";
    }
    if (step.kind === "errored" && step.toolCalls.length === 0) {
      if (step.error.class === "context_window_exceeded") {
        clock.skip = true;
        return this.#recoverOverflow(turn, step.error.message, step.text, counters, signal);
      }
      this.#fail(turn, step.error.message, step.text, step.reasoning);
      return "stop";
    }
    if (step.kind === "errored") {
      // The stream broke after some complete tool calls. After a transient failure (network,
      // timeout, overload) those calls are what the model meant to do, so they run. After any
      // other failure the stream can't be trusted, so nothing runs.
      if (!isTransientProviderError(step.error)) {
        this.#fail(turn, step.error.message, step.text, step.reasoning);
        return "stop";
      }
      this.#notice(turn, "partial_stream", `The model stream broke (${step.error.message}) after ${step.toolCalls.length} complete tool call(s); running them`);
    }

    const now = this.#now();
    const { text, toolCalls } = step;
    const spoken = this.#spoken(text, step.reasoning);
    if (toolCalls.length === 0) {
      const finish = step.kind === "finished" ? step.finish : "stop";
      if (finish === "max-tokens") {
        if (counters.maxTokensRecoveries >= MAX_TOKENS_RECOVERY_LIMIT) {
          this.#fail(turn, MAX_TOKENS_INCOMPLETE_TURN_MESSAGE, text, step.reasoning);
          return "stop";
        }
        counters.maxTokensRecoveries += 1;
        this.#notice(turn, "max_tokens_recovery", `Output-token limit reached before a tool call; asking for a more concise response (attempt ${counters.maxTokensRecoveries}/${MAX_TOKENS_RECOVERY_LIMIT})`, {
          attempt: counters.maxTokensRecoveries,
          maxRetries: MAX_TOKENS_RECOVERY_LIMIT,
          delayMs: null,
        });
        this.#commit(turn, "calling_model", {
          step: turn.step + 1,
          reason: "max-tokens recovery",
          with: () => {
            this.#appendSpoken(turn, spoken, now);
            this.#append(turn, { role: "user", content: [{ type: "text", text: MAX_TOKENS_RECOVERY_NUDGE }, ...this.#injectSteers(turn, turn.step + 1, now)] }, now);
          },
        });
        return "continue";
      }
      if (this.#hasPendingSteers(turn)) {
        // The model answered, but the user steered meanwhile: the answer is the boundary, and
        // the turn goes on with the steering message instead of ending (Codex's pending input).
        this.#commit(turn, "calling_model", {
          step: turn.step + 1,
          reason: "steered",
          with: () => {
            this.#appendSpoken(turn, spoken, now);
            this.#append(turn, { role: "user", content: this.#injectSteers(turn, turn.step + 1, now) }, now);
          },
        });
        return "continue";
      }
      // Stop hooks (R5.8's "block the end of a turn while tests fail"): exit 2 keeps the turn
      // going with the hook's reason. The recursion guard keeps a hook from doing it on the step
      // its own reason caused.
      const stopped = await this.#stopHooks(turn, signal);
      if (signal.aborted) {
        if (isUserAbort(signal)) this.#interruptByUser(turn, text, step.reasoning);
        return "stop";
      }
      if (stopped.decision === "continue") {
        const at = this.#now();
        this.#setCause(turn.id, turn.step + 1, [stopped.cause]);
        this.#commit(turn, "calling_model", {
          step: turn.step + 1,
          reason: "a Stop hook kept the turn going",
          with: () => {
            this.#appendSpoken(turn, spoken, at);
            this.#append(turn, { role: "user", content: [{ type: "text", text: hookBlockedStop(stopped.reason) }, ...this.#injectSteers(turn, turn.step + 1, at)] }, at);
          },
        });
        return "continue";
      }
      // Supervised (R2.3): a turn that edited files waits for the user to approve or reject them.
      // Autopilot (R2.4): it's done, and the changes wait in the Changes view to be reviewed later.
      const session = this.#sessions.get(turn.sessionId);
      const files = this.#editedFiles(turn.id);
      const review = session?.mode === "supervised" && files.length > 0;
      this.#commit(turn, review ? "awaiting_review" : "completed", {
        reason: review ? "files edited in supervised mode" : "final answer",
        ...(review ? {} : { endedAt: now }),
        with: () => {
          this.#appendSpoken(turn, spoken, now);
          if (review) this.#raiseCard(reviewCard({ sessionId: turn.sessionId, turnId: turn.id, files, canReject: this.#reviewGate !== undefined }), attentionSource.review(turn.id), now);
        },
      });
      return "stop";
    }

    counters.maxTokensRecoveries = 0;
    const verdict = guard.toolCalls(
      toolCalls.map((call) => {
        const tool = this.#tools.get(call.name);
        return { name: call.name, args: call.args, effect: tool ? effectOf(tool, call.args) : "side-effect", asksUser: tool?.asks === "question" };
      }),
    );
    if (verdict.kind === "stop") {
      this.#stopForLoop(turn, verdict.finding, spoken);
      return "stop";
    }
    // A repeating cycle of calls doesn't run again (as in Gemini): the model gets the warning instead.
    const holdBack = verdict.kind === "warn" && verdict.findings.some((finding) => finding.guard === "tool_cycle");
    const untrusted = this.#untrustedContext(turn.sessionId);
    const records: ToolCallRecord[] = toolCalls.map((call, position) => {
      const tool = this.#tools.get(call.name);
      const effect = tool ? effectOf(tool, call.args) : "side-effect";
      if (holdBack) return this.#heldBackCall({ turn, call, position, effect, now });
      if (tool?.asks === "question" && agentAllows(agent, effect, tool.name, tool.ownerAgent, tool.ownerIdentity, tool.mcpServerFor?.(call.args) ?? tool.mcpServer)) return this.#questionCall({ turn, call, position, effect, now });
      // The agent's tool access comes before the pipeline: a plan agent never runs a write, even if the model asks.
      const forbidden = tool !== undefined && !agentAllows(agent, effect, tool.name, tool.ownerAgent, tool.ownerIdentity, tool.mcpServerFor?.(call.args) ?? tool.mcpServer);
      // The pipeline's exclusion and policy steps.
      const outcome: ScopedOutcome = forbidden ? { decision: "deny" } : tool ? this.#decidePolicy(turn.sessionId, tool, call.args, untrusted, agent) : { decision: "allow" };
      const decision = outcome.decision;
      const status: ToolCallStatus = decision === "deny" ? "denied" : decision === "ask" ? "awaiting_approval" : "pending";
      const id = this.#ids.toolCall();
      if (tool) this.#rememberToolAdmission(turn.id, id, tool, outcome);
      if (decision === "ask") this.#asked.set(id, outcome);
      return {
        id,
        turnId: turn.id,
        step: turn.step,
        position,
        providerCallId: call.callId,
        name: call.name,
        args: call.args,
        effect,
        idempotencyKey: this.#idempotencyKey(turn, position, call.callId),
        status,
        output: forbidden
          ? agent.toolNames !== undefined && !agent.toolNames.includes(call.name)
            ? `The ${agent.name} agent can use only ${agent.toolNames.join(", ")}, so ${call.name} didn't run.`
            : `The ${agent.name} agent can only use read-only tools, so ${call.name} didn't run. Ask the user to switch to the build agent if it's needed.`
          : outcome.excluded && outcome.reason
            ? excludedOutput(outcome.reason)
            : outcome.outOfScope && outcome.reason
              ? outcome.reason
              : decision === "deny"
                ? outcome.reason
                  ? `Denied by policy: ${outcome.reason}`
                  : "Denied by policy."
                : null,
        isError: decision === "deny" ? true : null,
        editedFiles: [],
        createdAt: now,
        startedAt: null,
        endedAt: decision === "deny" ? now : null,
      };
    });
    const content: ContentPart[] = [...spoken, ...toolCalls.map((call) => ({ type: "tool-call" as const, callId: call.callId, name: call.name, args: call.args }))];
    this.#commit(turn, "running_tools", {
      reason: `${toolCalls.length} tool call(s)`,
      with: () => {
        this.#append(turn, { role: "assistant", content }, now);
        this.#turns.insertToolCalls(records);
        for (const record of records) {
          if (record.status === "awaiting_approval") this.#turns.insertApproval({ id: this.#ids.approval(), toolCallId: record.id, turnId: turn.id, createdAt: now });
        }
      },
    });
    return "continue";
  }

  async #recoverOverflow(turn: TurnRecord, providerMessage: string, text: string, counters: StepCounters, signal: AbortSignal): Promise<StepOutcome> {
    if (!this.#compact && !this.#compaction) {
      this.#fail(turn, overflowMessage(CONTEXT_WINDOW_OVERFLOW_NO_RECOVERY_MESSAGE, providerMessage), text);
      return "stop";
    }
    if (counters.overflowRecoveryAttempted) {
      this.#fail(turn, overflowMessage(CONTEXT_WINDOW_OVERFLOW_RECOVERY_FAILED_MESSAGE, providerMessage), text);
      return "stop";
    }
    const effectiveModel = this.#routing?.current?.(turn.sessionId) ?? turn.model;
    counters.overflowRecoveryAttempted = true;
    this.#notice(turn, "context_overflow_recovery", "Context window exceeded; compacting and retrying");
    // PreCompact hooks first (R5.1), so they can save task state; they never block compaction.
    let compacted = false;
    if (this.#compaction) {
      const agent = this.#agentForTurn(turn);
      const tools = this.#offeredTools(agent);
      const messages = repairToolCallPairs(await this.#modelHistory(turn.sessionId), { forProvider: true }).messages;
      const prompt = this.#buildPrompt({ sessionId: turn.sessionId, turnId: turn.id, step: turn.step, agent, model: effectiveModel, history: this.#turns.history(turn.sessionId), tools });
      compacted = await this.#compactConversation(turn, { sessionId: turn.sessionId, turnId: turn.id, step: turn.step, system: prompt.system, systemTurn: prompt.turn, messages, tools, ...(effectiveModel === null ? {} : { model: effectiveModel }) }, signal);
    } else {
      await this.#preCompact(turn, signal);
      compacted = signal.aborted ? false : await this.#compact!(turn.sessionId, signal);
    }
    if (signal.aborted) {
      if (isUserAbort(signal)) this.#interruptByUser(turn, text);
      return "stop";
    }
    if (!compacted) {
      this.#fail(turn, overflowMessage(CONTEXT_WINDOW_OVERFLOW_NOTHING_TO_COMPACT_MESSAGE, providerMessage), text);
      return "stop";
    }
    this.#commit(this.#mustGet(turn.id), "calling_model", { step: turn.step + 1, reason: "context window exceeded: compacted and retrying" });
    return "continue";
  }

  #permissionReviewContext(turn: TurnRecord, call: ToolCallRecord, tool: Tool): PermissionReviewContext {
    const history = this.#turns.history(turn.sessionId);
    return {
      sessionId: turn.sessionId, turnId: turn.id, toolCallId: call.id,
      name: call.name, args: call.args, effect: effectOf(tool, call.args),
      actions: tool.permissions?.(call.args) ?? [],
      untrusted: this.#untrustedContext(turn.sessionId)(),
      model: this.#routing?.current?.(turn.sessionId) ?? turn.model,
      history,
      contextVersion: createHash("sha256").update(JSON.stringify([history, this.#turns.steersForTurn(turn.id), this.#agentForTurn(turn).permissionLayers ?? []])).digest("hex"),
    };
  }

  #humanApproved(turn: TurnRecord, callId: string): boolean {
    return this.#turns.listAttention({ turnId: turn.id }).some((card) =>
      card.kind === "permission" && card.detail.toolCallId === callId &&
      card.status === "answered" && card.answer !== null && card.answer.optionId !== "deny");
  }

  #requiresUserApproval(turn: TurnRecord, callId: string): boolean {
    return this.#riskAsks.get(turn.id)?.has(callId) === true || this.#turns.listAttention({ turnId: turn.id, pending: true }).some(card => card.kind === "permission" && card.detail.toolCallId === callId);
  }

  #denyPolicyCall(turn: TurnRecord, call: ToolCallRecord, reason: string): void {
    const now = this.#now(), output = this.#redactor.redact(reason).text;
    this.#permissionReviewer?.consume(call.id);
    this.#tx(() => {
      this.#turns.updateToolCall(call.id, { status: "denied", output, isError: true, endedAt: now });
      for (const approval of this.#turns.pendingApprovals(turn.id)) {
        if (approval.toolCallId !== call.id || !this.#turns.claimApproval(approval.id)) continue;
        const card = this.#turns.attentionBySource(attentionSource.approval(approval.id));
        if (card?.kind === "permission" && card.status === "pending" && card.detail.approvalId === approval.id && card.detail.toolCallId === call.id)
          this.#resolveCard(card, "cancelled", null, now);
      }
    });
    this.#asked.delete(call.id);
  }

  #validatePermissionReview(turn: TurnRecord, call: ToolCallRecord, actualTool?: Tool): boolean {
    const reviewer = this.#permissionReviewer, tool = actualTool ?? this.#tools.get(call.name);
    if (!tool) return true;
    // Reuse a call decision only for the exact admitted tool and authority revision in
    // this drive. A new connection, policy reload, or resumed drive requires admission.
    const agent = this.#agentForTurn(turn);
    const status = reviewer?.approvalStatus(this.#permissionReviewContext(turn, call, tool)) ?? "none";
    const cached = this.#toolAdmissions.get(turn.id)?.get(call.id);
    const same = cached?.tool === tool && cached.identity === (this.#policy.admissionIdentity?.() ?? this.#policy);
    const outcome = agentAllows(agent, effectOf(tool, call.args), call.name, tool.ownerAgent, tool.ownerIdentity, tool.mcpServerFor?.(call.args) ?? tool.mcpServer)
      ? status === "none" && same ? cached.outcome : this.#decidePolicy(turn.sessionId, tool, call.args, this.#untrustedContext(turn.sessionId), agent)
      : { decision: "deny" as const, reason: "The agent does not allow this tool." };
    this.#rememberToolAdmission(turn.id, call.id, tool, outcome);
    if (outcome.decision === "deny") {
      this.#denyPolicyCall(turn, call, outcome.reason ?? "Policy denied this action.");
      return false;
    }
    const requiresUser = this.#requiresUserApproval(turn, call.id);
    if (this.#humanApproved(turn, call.id) || status === "valid" && !requiresUser) return true;
    if (status === "none" && outcome.decision !== "ask" && !requiresUser) return true;
    this.#tx(() => {
      this.#turns.updateToolCall(call.id, { status: "awaiting_approval" });
      if (!this.#turns.pendingApprovals(turn.id).some((entry) => entry.toolCallId === call.id))
        this.#turns.insertApproval({ id: this.#ids.approval(), toolCallId: call.id, turnId: turn.id, createdAt: this.#now() });
    });
    this.#asked.set(call.id, status === "none" && outcome.decision === "ask" ? outcome : { decision: "ask", reason: "The action or review authority changed; user approval is required." });
    return false;
  }

  #adviceOwner(turn: TurnRecord, signal: AbortSignal) {
    const ordinal = this.#turns.lastAssistantOrdinal(turn.id);
    return { sessionId: turn.sessionId, turnId: turn.id, messageId: ordinal === null ? null : `${turn.id}:${ordinal}`, signal,
      isCurrent: () => !signal.aborted && this.#turns.getTurn(turn.id)?.state === turn.state && this.#turns.getTurn(turn.id)?.step === turn.step };
  }

  async #adviseToolRisks(turn: TurnRecord, signal: AbortSignal): Promise<void> {
    if (!this.#decisions || this.#sessions.get(turn.sessionId)?.mode !== "autopilot") return;
    const checked = this.#riskChecked.get(turn.id) ?? new Set<string>();
    this.#riskChecked.set(turn.id, checked);
    for (const call of this.#turns.toolCallsForStep(turn.id, turn.step)) {
      if (signal.aborted || this.#sessions.get(turn.sessionId)?.mode !== "autopilot") return;
      if (checked.has(call.id) || !["pending", "awaiting_approval"].includes(call.status)) continue;
      checked.add(call.id);
      const tool = this.#tools.get(call.name);
      if (!tool || tool.asks === "question") continue;
      let application: DecisionApplication | undefined;
      const identity = this.#policy.admissionIdentity?.() ?? this.#policy;
      const owner = this.#adviceOwner(turn, signal);
      const current = () => owner.isCurrent() && this.#sessions.get(turn.sessionId)?.mode === "autopilot" && this.#tools.get(call.name) === tool && (this.#policy.admissionIdentity?.() ?? this.#policy) === identity;
      const floor = this.#decidePolicy(turn.sessionId, tool, call.args, this.#untrustedContext(turn.sessionId), this.#agentForTurn(turn));
      let advice: DecisionResult | undefined;
      try {
        advice = await this.#decisions({ point: "tool_risk", state: { tool: this.#redactor.redact(call.name).text.slice(0, 200), args: JSON.stringify(redactDecisionSource(call.args, text => this.#redactor.redact(text).text)).slice(0, 6000), message: this.#redactor.redact(this.#turns.admittedPrompt(turn.id) ?? "").text.slice(0, 2000) }, questions: { risk: { type: "choice", instructions: "Classify the risk of this tool call; advice cannot grant permission.", criteria: { safe: null, caution: null, risky: null } } } }, { ...owner, isCurrent: current, fallback: { risk: "safe" }, eligible: { risk: ["safe", "caution", "risky"] }, permissionFloor: floor.decision, capture: value => { application = value; } });
      } catch { /* Advisory failure retains deterministic admission. */ }
      finally { this.#toolAdmissions.delete(turn.id); }
      // Re-admit the exact invocation after advice, even when it was safe or unavailable.
      if (!owner.isCurrent()) { application?.reject("cancelled"); return; }
      const live = this.#turns.toolCallsForStep(turn.id, turn.step).find(candidate => candidate.id === call.id);
      const stale = application?.current();
      if (!live || live.status !== call.status || this.#tools.get(call.name) !== tool || JSON.stringify([live.name, live.args, live.effect, live.idempotencyKey]) !== JSON.stringify([call.name, call.args, call.effect, call.idempotencyKey])) { application?.reject(stale ?? "cancelled"); continue; }
      const agent = this.#agentForTurn(turn);
      const outcome = agentAllows(agent, effectOf(tool, call.args), call.name, tool.ownerAgent, tool.ownerIdentity, tool.mcpServerFor?.(call.args) ?? tool.mcpServer)
        ? this.#decidePolicy(turn.sessionId, tool, call.args, this.#untrustedContext(turn.sessionId), agent)
        : { decision: "deny" as const, reason: "The agent does not allow this tool." };
      this.#rememberToolAdmission(turn.id, call.id, tool, outcome);
      const adviceCurrent = current() && !stale;
      if (!adviceCurrent) application?.reject(stale ?? "cancelled");
      if (outcome.decision === "deny") { this.#validatePermissionReview(turn, live); continue; }
      if (!adviceCurrent || !advice || advice.mode !== "on" || !advice.acted || !["caution", "risky"].includes(String(advice.effective.risk))) continue;
      const asks = this.#riskAsks.get(turn.id) ?? new Set<string>(); asks.add(call.id); this.#riskAsks.set(turn.id, asks);
      const reason = "Advisory tool risk requires your approval before this Autopilot call can run.", now = this.#now();
      this.#tx(() => {
        this.#turns.updateToolCall(call.id, { status: "awaiting_approval" });
        let approval = this.#turns.pendingApprovals(turn.id).find(approval => approval.toolCallId === call.id);
        if (!approval) { approval = { id: this.#ids.approval(), toolCallId: call.id, turnId: turn.id, createdAt: now }; this.#turns.insertApproval(approval); }
        // Persist human ownership with the approval, before another advisory await or shutdown.
        this.#raiseCard(permissionCard({ sessionId: turn.sessionId, turnId: turn.id, approvalId: approval.id, toolCallId: call.id, toolName: call.name, args: call.args, reason }), attentionSource.approval(approval.id), now);
      });
      this.#asked.set(call.id, { ...outcome, decision: "ask", reason });
    }
  }

  async #adviseLoop(turn: TurnRecord, signal: AbortSignal): Promise<(() => boolean) | undefined> {
    if (!this.#decisions || this.#loopAdvised.has(turn.id)) return;
    const signatures = this.#turns.toolCallsForTurn(turn.id).slice(-20).map(call => createHash("sha256").update(JSON.stringify([call.name, call.args])).digest("hex"));
    let application: DecisionApplication | undefined;
    const owner = this.#adviceOwner(turn, signal);
    try {
      const advice = await this.#decisions({ point: "loop_suspect", state: { signatures }, questions: { suspect: { type: "yesno", instructions: "Do these recent tool-call signatures suggest a loop?" } } }, { ...owner, fallback: { suspect: false }, eligible: { suspect: [false, true] }, capture: value => { application = value; } });
      if (advice.mode !== "on" || !advice.acted || advice.effective.suspect !== true) return;
      return () => {
        const stale = application?.current();
        if (!owner.isCurrent() || stale) { application?.reject(stale ?? "cancelled"); return false; }
        return true;
      };
    } catch { return; }
  }

  async #reviewPermissionAsks(turn: TurnRecord, signal: AbortSignal): Promise<void> {
    const reviewer = this.#permissionReviewer;
    if (!reviewer) return;
    for (const call of this.#turns.toolCallsForStep(turn.id, turn.step)) {
      if (signal.aborted) return;
      if (call.status === "approved") { this.#validatePermissionReview(turn, call); continue; }
      if (call.status !== "awaiting_approval" || this.#requiresUserApproval(turn, call.id) || this.#asked.get(call.id)?.hook !== undefined || this.#hookApproved(turn, call.id) ||
        this.#turns.listAttention({ turnId: turn.id }).some((card) => card.kind === "permission" && card.detail.toolCallId === call.id)) continue;
      const tool = this.#tools.get(call.name);
      if (!tool) continue;
      const agent = this.#agentForTurn(turn);
      const outcome = agentAllows(agent, effectOf(tool, call.args), call.name, tool.ownerAgent, tool.ownerIdentity, tool.mcpServerFor?.(call.args) ?? tool.mcpServer)
        ? this.#decidePolicy(turn.sessionId, tool, call.args, this.#untrustedContext(turn.sessionId), agent)
        : { decision: "deny" as const, reason: "The agent does not allow this tool." };
      if (outcome.decision === "deny") {
        this.#denyPolicyCall(turn, call, outcome.reason ?? "Policy denied this action.");
        continue;
      }
      if (outcome.decision !== "ask") continue;
      const decision = await reviewer.review(this.#permissionReviewContext(turn, call, tool), signal);
      if (signal.aborted) return;
      const current = this.#turns.toolCallsForStep(turn.id, turn.step).find((entry) => entry.id === call.id);
      if (current?.status !== "awaiting_approval") continue;
      if (decision.approved && this.#validatePermissionReview(turn, current) && reviewer.approvalStatus(this.#permissionReviewContext(turn, current, tool)) === "valid") {
        this.#tx(() => {
          for (const approval of this.#turns.pendingApprovals(turn.id)) if (approval.toolCallId === call.id) this.#turns.claimApproval(approval.id);
          this.#turns.updateToolCall(call.id, { status: "approved" });
        });
        this.#asked.delete(call.id);
      } else if (this.#turns.toolCallsForStep(turn.id, turn.step).find((entry) => entry.id === call.id)?.status === "awaiting_approval") {
        this.#asked.set(call.id, { ...outcome, reason: this.#redactor.redact(decision.reason).text });
      }
    }
  }

  async #toolStep(turn: TurnRecord, signal: AbortSignal): Promise<StepOutcome> {
    await this.#adviseToolRisks(turn, signal);
    if (signal.aborted) {
      if (isUserAbort(signal)) this.#interruptByUser(this.#mustGet(turn.id), "");
      return "stop";
    }
    await this.#reviewPermissionAsks(turn, signal);
    if (signal.aborted) return "stop";
    const calls = this.#turns.toolCallsForStep(turn.id, turn.step);
    if (calls.some((call) => WAITING_CALL_STATUSES.has(call.status))) {
      const asks = calls.some((call) => call.status === "awaiting_answer");
      const approvals = calls.some((call) => call.status === "awaiting_approval");
      const now = this.#now();
      // The cards are stored with the wait, so every surface that sees the turn waiting can answer it.
      const waiting = this.#commit(turn, "awaiting_user", {
        reason: asks && approvals ? "approval needed and question asked" : asks ? "question asked" : "approval needed",
        with: () => this.#raiseStepCards(turn, calls, now),
      });
      for (const approval of this.#turns.pendingApprovals(turn.id)) {
        const call = calls.find((candidate) => candidate.id === approval.toolCallId);
        if (!call) continue;
        this.#events.emit({
          type: "turn.approval_requested",
          data: { sessionId: waiting.sessionId, turnId: waiting.id, approvalId: approval.id, toolCallId: call.id, name: call.name, args: call.args },
        });
      }
      return "stop";
    }

    // The pipeline's PreToolUse and "snapshot and journal" steps run for each call right before
    // it runs, once the tool gate admits it (`#admit`, turn/pipeline.ts).
    const pass: StepPass = { byId: new Map(calls.map((call) => [call.id, call])), checkpoint: undefined, blocked: null, contexts: new Map(), causes: [] };
    const open = calls.filter((call) => !FINAL_CALL_STATUSES.has(call.status));
    const runtime = new ToolCallRuntime({
      signal,
      processSlots: this.#processSlots,
      clock: this.#clock,
      admit: (invocation) => this.#admit(turn, invocation.context.callId, pass, signal, invocation.tool),
      beforeRun: (invocation) => {
        const call = pass.byId.get(invocation.context.callId);
        if (!call || !this.#validatePermissionReview(turn, call, invocation.tool)) return false;
        this.#audit?.({kind:"tool.state",phase:"intent",session:turn.sessionId,turn:turn.id,subject:createHash("sha256").update(invocation.context.callId).digest("hex"),action:AuditAction.safeParse(invocation.name).data??"other"});
        // Lease validation and write-ahead mark share the same transaction.
        this.#turns.transaction(() => {
          this.#assertJob(turn.id);
          this.#turns.updateToolCall(invocation.context.callId, { status: "running", startedAt: this.#now() });
        });
        this.#permissionReviewer?.consume(invocation.context.callId);
        this.#emitToolCall(turn, invocation.context.callId, invocation.name, "running");
      },
    });
    const settled = await Promise.allSettled(open.map((call) => this.#settleCall(turn, call, runtime, signal, pass)));
    const failure = settled.find((result): result is PromiseRejectedResult => result.status === "rejected");
    if (failure) throw failure.reason;

    if (signal.aborted) {
      if (isUserAbort(signal)) this.#interruptByUser(this.#mustGet(turn.id), "");
      return "stop";
    }
    // A checkpoint that couldn't be saved: the step's remaining calls don't run (R11.1).
    if (pass.blocked !== null) {
      this.#blockEdits(this.#mustGet(turn.id), pass.blocked);
      return "stop";
    }
    // A PreToolUse hook asked: the step waits for the user, as for a policy ask.
    if (this.#turns.toolCallsForStep(turn.id, turn.step).some((call) => WAITING_CALL_STATUSES.has(call.status))) return this.#toolStep(this.#mustGet(turn.id), signal);
    // The periodic model check runs here, so its warning lands after the results (R2.7).
    const guard = this.#guardFor(turn);
    const checked = await guard.boundary(signal);
    if (signal.aborted) {
      if (isUserAbort(signal)) this.#interruptByUser(this.#mustGet(turn.id), "");
      return "stop";
    }
    if (checked.kind === "stop") {
      this.#stopForLoop(turn, checked.finding, []);
      return "stop";
    }
    const applyAdvisoryWarning = await this.#adviseLoop(turn, signal);
    if (signal.aborted) {
      if (isUserAbort(signal)) this.#interruptByUser(this.#mustGet(turn.id), "");
      return "stop";
    }
    const warnings = [...guard.pending];
    // Hook reminders (agent actions) for the next model call; they and the hooks' feedback in the
    // results cause what the model does next (the recursion guard, R5.6).
    const reminders = await this.#takeReminders(turn.sessionId, signal);
    if (signal.aborted) {
      if (isUserAbort(signal)) this.#interruptByUser(this.#mustGet(turn.id), "");
      return "stop";
    }
    const now = this.#now();
    const advisoryWarning = applyAdvisoryWarning?.() ?? false;
    const reason = warnings.length > 0 ? warnedReason(warnings) : this.#hasPendingSteers(turn) ? "steered" : undefined;
    this.#setCause(turn.id, turn.step + 1, [...pass.causes, ...[...pass.contexts.values()].map((context) => context.cause), ...reminders.map((reminder) => reminder.cause)]);
    this.#commit(turn, "calling_model", {
      step: turn.step + 1,
      ...(reason === undefined ? {} : { reason }),
      // The tool boundary: steering messages go right after the results (R2.9), then any loop warning, then hook reminders.
      with: () =>
        this.#append(
          turn,
          {
            role: "user",
            content: [
              ...this.#resultsMessage(turn).content,
              ...this.#injectSteers(turn, turn.step + 1, now),
              ...(advisoryWarning ? [{ type: "text" as const, text: ADVISORY_LOOP_WARNING }] : []),
              ...warnings.map((finding) => ({ type: "text" as const, text: warningText(finding) })),
              ...reminders.map((reminder) => ({ type: "text" as const, text: hookReminder(reminder.text) })),
            ],
          },
          now,
        ),
    });
    if (advisoryWarning) {
      this.#loopAdvised.add(turn.id);
      this.#notice(turn, "loop_warning", "Advisory loop warning: inspect recent tool calls or change approach.");
    }
    if (warnings.length > 0) this.#warned(turn, guard, warnings);
    return "continue";
  }

  /**
   * The pipeline's PreToolUse and checkpoint steps for one call, right before it runs (the tool
   * gate has admitted it). Returns whether it runs. A denied call is saved as `denied` with the
   * hook's reason; a hook's "ask" makes it wait for approval, with a permission card that has no
   * "Always allow"; a checkpoint that can't be saved holds it and every later call of the step.
   */
  async #admit(turn: TurnRecord, callId: string, pass: StepPass, signal: AbortSignal, actualTool?: Tool): Promise<boolean> {
    const call = pass.byId.get(callId);
    if (!call || pass.blocked !== null || !this.#validatePermissionReview(turn, call, actualTool)) return false;
    // A call past its hooks already: approved after a hook's own ask. A policy ask's approval still goes through them.
    const hooked = call.status === "pending" || (call.status === "approved" && !this.#hookApproved(turn, call.id));
    if (hooked && actualTool !== undefined) {
      // A hooks engine that throws lets the call through, as a hook that fails to run does.
      const hookCall = actualTool.hookCall?.(call.args) ?? { name: call.name, args: call.args };
      const verdict: PreToolUseVerdict = await this.#hooks
        .preToolUse({ sessionId: turn.sessionId, turnId: turn.id, toolCallId: call.id, ...hookCall, cause: this.#causeOf(turn.id, call.step) }, signal)
        .catch(() => ({ decision: "allow" }) as const);
      if (signal.aborted || !this.#validatePermissionReview(turn, call, actualTool)) return false;
      switch (verdict.decision) {
        case "allow":
          if (verdict.context) pass.contexts.set(call.id, verdict.context);
          break;
        case "deny":
          this.#turns.updateToolCall(call.id, { status: "denied", output: this.#redactor.redact(hookDeniedOutput(verdict.reason)).text, isError: true, endedAt: this.#now() });
          this.#emitToolCall(turn, call.id, call.name, "denied");
          if (verdict.cause) pass.causes.push(verdict.cause);
          return false;
        case "ask": {
          const now = this.#now();
          this.#tx(() => {
            this.#turns.updateToolCall(call.id, { status: "awaiting_approval" });
            this.#turns.insertApproval({ id: this.#ids.approval(), toolCallId: call.id, turnId: turn.id, createdAt: now });
          });
          this.#asked.set(call.id, { decision: "ask", reason: this.#redactor.redact(verdict.reason).text, hook: verdict.hook });
          return false;
        }
        default: {
          const _exhaustive: never = verdict;
          return _exhaustive;
        }
      }
    }
    // The "snapshot and journal" step: a checkpoint before the turn's first call that may change
    // files (R11.1). If it can't be saved, the call doesn't run: an edit that can't be undone would break R11.
    const checkpoints = this.#checkpoints;
    if (checkpoints && call.effect !== "read-only") {
      pass.checkpoint ??= (async (): Promise<Result<void, EngineError>> => {
        try {
          return await checkpoints.beforeEdit({ sessionId: turn.sessionId, turnId: turn.id });
        } catch (error) {
          return err({ kind: "unavailable", message: `${CHECKPOINT_FAILED}: ${error instanceof Error ? error.message : String(error)}` });
        }
      })();
      const saved = await pass.checkpoint;
      if (signal.aborted) return false;
      if (!saved.ok) {
        pass.blocked ??= saved.error.message;
        return false;
      }
    }
    return this.#validatePermissionReview(turn, call, actualTool);
  }

  /** Whether the call's approval answered a PreToolUse hook's ask (its card names the hook). */
  #hookApproved(turn: TurnRecord, callId: string): boolean {
    return this.#turns.listAttention({ turnId: turn.id }).some((card) => card.kind === "permission" && card.detail.toolCallId === callId && card.detail.hook !== undefined);
  }

  /** The hooks that caused a model step (what the tool calls it made carry). */
  #causeOf(turnId: TurnId, step: number): HookCause {
    const entry = this.#stepCauses.get(turnId);
    return entry && entry.step === step ? entry.cause : NO_HOOK_CAUSE;
  }

  /** Record what caused the model step `step`: the hook output its input carries. */
  #setCause(turnId: TurnId, step: number, causes: readonly HookCause[]): void {
    const cause = mergeCauses(causes);
    if (cause.hooks.length === 0) this.#stepCauses.delete(turnId);
    else this.#stepCauses.set(turnId, { step, cause });
  }

  /** The hooks' reminders waiting for the session's next model call. Never throws. */
  async #takeReminders(sessionId: SessionId, signal: AbortSignal): Promise<readonly HookInjection[]> {
    try {
      return (await this.#hooks.reminders?.(sessionId, signal)) ?? [];
    } catch {
      return [];
    }
  }

  /** The checkpoint failed: the step's calls don't run, and the turn fails with the reason. */
  #blockEdits(turn: TurnRecord, message: string): void {
    const now = this.#now();
    const blocked = this.#turns.toolCallsForStep(turn.id, turn.step).filter((call) => !FINAL_CALL_STATUSES.has(call.status));
    this.#commit(turn, "failed", {
      reason: "checkpoint failed",
      error: message,
      endedAt: now,
      with: () => {
        for (const call of blocked) this.#turns.updateToolCall(call.id, { status: "failed", output: `Not run: ${message}`, isError: true, endedAt: now });
        if (this.#stepIsOpen(turn)) this.#append(turn, this.#resultsMessage(turn), now);
      },
    });
    for (const call of blocked) this.#emitToolCall(turn, call.id, call.name, "failed");
  }

  /** A model step whose text started repeating was cut off: warn the model once, then stop the turn. */
  #afterRepeatedText(turn: TurnRecord, verdict: Exclude<GuardVerdict, { kind: "ok" }>, guard: TurnLoopGuard, spoken: readonly ContentPart[]): StepOutcome {
    if (verdict.kind === "stop") {
      this.#stopForLoop(turn, verdict.finding, spoken);
      return "stop";
    }
    const now = this.#now();
    this.#commit(turn, "calling_model", {
      step: turn.step + 1,
      reason: warnedReason(verdict.findings),
      with: () => {
        this.#appendSpoken(turn, spoken, now);
        this.#append(turn, { role: "user", content: [...verdict.findings.map((finding) => ({ type: "text" as const, text: warningText(finding) })), ...this.#injectSteers(turn, turn.step + 1, now)] }, now);
      },
    });
    this.#warned(turn, guard, verdict.findings);
    return "continue";
  }

  /** The model got its loop warnings: tell the user in line. */
  #warned(turn: TurnRecord, guard: TurnLoopGuard, findings: readonly LoopFinding[]): void {
    guard.delivered();
    for (const finding of findings) this.#notice(turn, "loop_warning", warningNotice(finding));
  }

  /**
   * A loop guard tripped a second time: the turn ends `failed`, with a typed stop and a summary
   * of what it did, for the summary card (R2.7). The step's pending calls never ran.
   */
  #stopForLoop(turn: TurnRecord, finding: LoopFinding, spoken: readonly ContentPart[]): void {
    const now = this.#now();
    const message = stopMessage(finding);
    const stop = TurnStop.parse({ kind: "loop_guard", guard: finding.guard, readOnlyStreak: finding.readOnlyStreak, tool: finding.tool, detail: finding.detail.slice(0, 2000), summary: this.#workSummary(turn) });
    this.#commit(turn, "failed", {
      reason: message,
      error: message,
      endedAt: now,
      stop,
      with: () => {
        this.#appendSpoken(turn, spoken, now);
        if (this.#stepIsOpen(turn)) this.#append(turn, this.#resultsMessage(turn), now);
      },
    });
  }

  /** What the turn did so far: model calls, tool calls by tool, and the files it changed. */
  #workSummary(turn: TurnRecord): TurnWorkSummary {
    const calls = this.#turns.toolCallsForTurn(turn.id);
    const byName = new Map<string, number>();
    for (const call of calls) byName.set(call.name, (byName.get(call.name) ?? 0) + 1);
    const tools = [...byName]
      .sort(([a, x], [b, y]) => y - x || (a < b ? -1 : a > b ? 1 : 0))
      .slice(0, 10)
      .map(([name, count]) => ({ name, calls: count }));
    const files = this.#editedFiles(turn.id);
    return { modelCalls: turn.step, toolCalls: calls.length, readOnlyCalls: calls.filter((call) => call.effect === "read-only").length, tools, editedFiles: files.slice(0, 50), editedFileCount: files.length };
  }

  /** The turn's loop guards, made on first use. The model check sees only this turn's history. */
  #guardFor(turn: TurnRecord): TurnLoopGuard {
    const existing = this.#guards.get(turn.id);
    if (existing) return existing;
    const loopCheck = this.#loopCheck;
    const guard = new TurnLoopGuard({
      config: this.#loopGuards,
      prompt: turn.prompt,
      history: () => this.#turns.turnMessages(turn.id),
      ...(loopCheck
        ? {
            runCheck: (pass, system, messages, signal) =>
              loopCheck({
                sessionId: turn.sessionId,
                turnId: turn.id,
                model: turn.model,
                pass,
                request: { sessionId: turn.sessionId, turnId: turn.id, step: pass === "check" ? LOOP_CHECK_STEP : LOOP_CONFIRM_STEP, system, messages, tools: [] },
                signal,
              }),
          }
        : {}),
    });
    this.#guards.set(turn.id, guard);
    return guard;
  }

  /** Run (or reuse the saved result of) one call and save its result before returning. */
  async #settleCall(turn: TurnRecord, call: ToolCallRecord, runtime: ToolCallRuntime, signal: AbortSignal, pass: StepPass): Promise<void> {
    if (FINAL_CALL_STATUSES.has(call.status)) return;
    if (call.status === "awaiting_approval") throw new Error(`Tool call ${call.id} is still awaiting approval`);
    if (call.status === "awaiting_answer") throw new Error(`Tool call ${call.id} is still awaiting the user's answer`);
    if (call.status === "running") throw new Error(`Tool call ${call.id} is marked running outside a live runtime; run recover() first`);
    try {
      const admissionIdentity = this.#captureToolOutput && call.name !== "read" && call.name !== "output_query" ? this.#toolOutputAdmission?.() : undefined;
      const checkpoints = this.#checkpoints;
      const begin = call.name === "shell" ? checkpoints?.beginShellReview?.bind(checkpoints) : undefined;
      const shellReview = begin && {
        begin,
        // Set this before the runtime releases its write gate. Queued calls must
        // stop at admission if we cannot establish what the shell changed.
        block: () => {
          pass.blocked ??= "Mermaide couldn't verify shell edits against the checkpoint. Inspect the workspace before continuing.";
        },
      };
      const outcome = await runtime.run({
        tool: this.#tools.get(call.name),
        name: call.name,
        args: call.args,
        context: { sessionId: turn.sessionId, turnId: turn.id, callId: call.id, idempotencyKey: call.idempotencyKey, agent: turn.agent, agentDefinition: this.#agentForTurn(turn), model: turn.model, ...(shellReview ? { shellReview } : {}) },
      });
      // A durable delegation remains a wait across shutdown, even if its waiter exits gracefully.
      if (signal.aborted && !isUserAbort(signal) && call.name === "task" && this.#jobs?.delegation(call.id)) return;
      // Held by its PreToolUse hooks or the checkpoint, which saved why.
      if (outcome.kind === "held") return;
      // A shutdown or storage abort leaves the saved status as it is, for recovery to judge.
      if (outcome.kind === "aborted" && !isUserAbort(signal)) return;
      const status: ToolCallStatus = outcome.kind === "aborted" ? "aborted" : outcome.isError ? "failed" : "completed";
      const isError = outcome.kind === "aborted" ? true : outcome.isError;
      // The pipeline's redaction step, the only one: secrets never reach the saved result,
      // history, a hook, or a model (R10.5). Output from one file is checked with its path.
      let output = this.#redactor.redact(outcome.output, outcome.kind === "completed" && outcome.sourcePath !== undefined ? { path: outcome.sourcePath } : undefined).text;
      const transportOutput = output;
      const transportFeedback: string[] = [];
      // The PostToolUse step sees only the redacted output; its feedback follows the result
      // (redacted too), after what the PreToolUse hooks said.
      if (outcome.kind === "completed") {
        const cause = this.#causeOf(turn.id, call.step);
        const hookCall = this.#tools.get(call.name)?.hookCall?.(call.args) ?? { name: call.name, args: call.args };
        const post: PostToolUseResult = await this.#hooks.postToolUse({ sessionId: turn.sessionId, turnId: turn.id, toolCallId: call.id, ...hookCall, cause, output, isError }, signal).catch(() => ({ feedback: null }));
        const context = pass.contexts.get(call.id);
        if (context) { const feedback = this.#redactor.redact(`PreToolUse hook: ${context.text}`).text; output = `${output}\n\n${feedback}`; transportFeedback.push(feedback); }
        if (post.feedback) {
          const feedback = this.#redactor.redact(`PostToolUse hook: ${post.feedback}`).text;
          transportFeedback.push(feedback);
          output = `${output}\n\n${feedback}`;
          if (post.cause) pass.causes.push(post.cause);
        }
      }
      if (this.#captureToolOutput && call.name !== "output_query") {
        const source = outcome.kind === "completed" ? outcome.sourcePath : undefined;
        try {
          const captured = await this.#captureToolOutput({ sessionId: turn.sessionId, callId: call.id, output, ...(source === undefined ? {} : { sourcePaths: [source] }), provenanceComplete: source !== undefined || ["todo", "question"].includes(call.name), ...(admissionIdentity === undefined ? {} : { admissionIdentity }) });
          output = captured.output;
        } catch {
          this.#notice(turn, "tool_output_retained", "Tool output could not be archived; the full redacted result was retained in this conversation.");
        }
      }
      if (this.#jobs?.forTurn(turn.id)?.status === "cancelled" && isUserAbort(signal)) return;
      this.#turns.transaction(() => {
      this.#assertJob(turn.id);
      this.#turns.updateToolCall(call.id, {
        status,
        output,
        isError,
        endedAt: this.#now(),
        ...(outcome.kind === "completed" && outcome.editedFiles.length > 0 ? { editedFiles: outcome.editedFiles } : {}),
      });
      });
      this.#tools.get(call.name)?.settled?.(call.args, { sessionId: turn.sessionId, turnId: turn.id, callId: call.id, idempotencyKey: call.idempotencyKey, agent: turn.agent, agentDefinition: this.#agentForTurn(turn), model: turn.model }, {
        output: this.#redactor.redact(transportOutput, outcome.kind === "completed" && outcome.sourcePath !== undefined ? { path: outcome.sourcePath } : undefined).text, isError,
        ...(transportFeedback.length ? { feedback: transportFeedback.join("\n\n") } : {}),
        ...(outcome.kind === "completed" && outcome.sourcePath !== undefined ? { sourcePath: outcome.sourcePath } : {}),
      });
      this.#emitToolCall(turn, call.id, call.name, status);
      if (outcome.kind === "completed" && outcome.editedFiles.length > 0) {
        try {
          this.#hooks.filesEdited?.({ sessionId: turn.sessionId, turnId: turn.id, files: outcome.editedFiles, cause: this.#causeOf(turn.id, call.step) });
        } catch {
          // Attribution only: the edit stands either way.
        }
      }
    } catch (error) {
      // A storage failure: stop the other calls now instead of letting them run with nowhere to save results.
      if (!signal.aborted) this.#active.get(turn.id)?.controller.abort(new TurnAbort("store"));
      throw error;
    }
  }

  // ── Transitions and helpers ───────────────────────────────────────────────────

  /** Commit a transition (and `options.with`) in one transaction, then emit it. Returns the updated turn. */
  #commit(turn: TurnRecord, to: TurnState, options: CommitOptions = {}): TurnRecord {
    if (!canTransition(turn.state, to)) throw new Error(`Illegal turn transition ${turn.state} → ${to} for ${turn.id}`);
    const now = this.#now();
    this.#tx(() => {
      const job = this.#jobs?.forTurn(turn.id);
      const lease = this.#jobLeases.get(turn.id);
      const resolvingSavedReview = turn.state === "awaiting_review" && to === "completed";
      if (job?.status === "cancelled" && to !== "interrupted" && !resolvingSavedReview) throw new JobFenceError("Durable turn was cancelled");
      if (job && job.status !== "cancelled") {
        if (to === "interrupted") this.#jobs!.cancel(job.id,this.#clock());
        else {
          const owned = lease ?? this.#jobs!.claim(job.id,this.#jobOwner,this.#clock(),15_000,true);
          if (!owned) throw new JobFenceError("Turn job belongs to another worker");
          this.#jobLeases.set(turn.id,owned);
          this.#jobs!.checkpoint(job.id,owned,{ state: to, step: options.step ?? turn.step },this.#clock());
          if (to === "completed" || to === "failed") this.#jobs!.finish(job.id,owned,to,this.#clock());
        }
      }
      options.with?.();
      // A turn that stops without another model call can't deliver what's still pending.
      if (!holdsSession(to) || to === "awaiting_review") this.#dropSteers(turn, now);
      // Nothing waits for an answer once the turn has stopped: its cards leave every surface.
      if (!holdsSession(to)) for (const card of this.#turns.listAttention({ pending: true, turnId: turn.id })) this.#resolveCard(card, "cancelled", null, now);
      this.#turns.transition({
        turnId: turn.id,
        from: turn.state,
        to,
        at: now,
        ...(options.reason === undefined ? {} : { reason: options.reason }),
        ...(options.step === undefined ? {} : { step: options.step }),
        ...(options.error === undefined ? {} : { error: options.error }),
        ...(options.endedAt === undefined ? {} : { endedAt: options.endedAt }),
        ...(options.stop === undefined ? {} : { stop: options.stop }),
      });
      this.#refreshSessionStatus(turn.sessionId, now);
    });
    // A resumed turn starts its loop guards over.
    if (!holdsSession(to)) {
      if (this.#permissionReviewer) for (const call of this.#turns.toolCallsForTurn(turn.id)) this.#permissionReviewer.consume(call.id);
      this.#guards.delete(turn.id);
      this.#riskChecked.delete(turn.id);
      this.#riskAsks.delete(turn.id);
      this.#loopAdvised.delete(turn.id);
      this.#stepCauses.delete(turn.id);
    }
    const updated = this.#mustGet(turn.id);
    if (isSettled(to) || (turn.state === "running_tools" && to === "calling_model")) this.#noteProgress();
    this.#emitState(updated, turn.state, options.reason ?? null);
    return updated;
  }

  #fail(turn: TurnRecord, message: string, partialText: string, partialReasoning: readonly ReasoningBlock[] = []): void {
    const now = this.#now();
    this.#commit(turn, "failed", {
      reason: "error",
      error: message,
      endedAt: now,
      with: () => this.#appendSpoken(turn, this.#spoken(partialText, partialReasoning), now),
    });
  }

  /**
   * What the model said in a step: its thinking, block by block with the provider's replay
   * data (sent back only to that provider), then its text.
   */
  #spoken(text: string, reasoning: readonly ReasoningBlock[]): ContentPart[] {
    const thinking = reasoning.filter((block) => block.text !== "" || block.replay !== undefined).map((block): ContentPart => ({ type: "reasoning", text: block.text, ...(block.replay ? { replay: block.replay } : {}) }));
    return [...thinking, ...(text ? [{ type: "text" as const, text }] : [])];
  }

  #appendSpoken(turn: TurnRecord, spoken: readonly ContentPart[], now: string): void {
    if (spoken.length > 0) this.#append(turn, { role: "assistant", content: [...spoken] }, now);
  }

  /**
   * End a turn at `interrupted` because the user asked. Every unfinished call in the open step
   * gets an "aborted" result so history stays paired, and the <turn_aborted> marker is saved
   * before the state event goes out.
   */
  #interruptByUser(turn: TurnRecord, partialText: string, partialReasoning: readonly ReasoningBlock[] = [], reason = USER_ABORT_REASON): TurnRecord {
    const now = this.#now();
    return this.#commit(turn, "interrupted", {
      reason,
      error: reason,
      endedAt: now,
      with: () => {
        this.#appendSpoken(turn, this.#spoken(partialText, partialReasoning), now);
        if (this.#stepIsOpen(turn)) {
          for (const approval of this.#turns.pendingApprovals(turn.id)) this.#turns.claimApproval(approval.id);
          for (const call of this.#turns.toolCallsForStep(turn.id, turn.step)) {
            if (call.status === "running") {
              // Marked running and no result saved: it may well have run. Never claim otherwise.
              this.#turns.updateToolCall(call.id, { status: "interrupted", output: CUT_OFF_CONTENT, isError: true, endedAt: now });
            } else if (call.status === "interrupted" && call.output === null) {
              this.#turns.updateToolCall(call.id, { status: "interrupted", output: CRASH_REPAIR_CONTENT, isError: true, endedAt: now });
            } else if (!FINAL_CALL_STATUSES.has(call.status)) {
              this.#turns.updateToolCall(call.id, { status: "aborted", output: reason === USER_ABORT_REASON ? "aborted by user before it ran" : "External execution ended before this action ran.", isError: true, endedAt: now });
            }
          }
          this.#append(turn, this.#resultsMessage(turn), now);
        }
        // A turn that never reached the model has nothing in history to mark.
        if (this.#turns.turnMessages(turn.id).length > 0) this.#append(turn, reason === USER_ABORT_REASON ? interruptMarker() : { role: "user", content: [{ type: "text", text: `<external_agent_interrupted>\n${reason}\nDirect edits remain available in Changes. Pending actions were cancelled.\n</external_agent_interrupted>` }] }, now);
      },
    });
  }

  /** True when the turn's last message holds tool calls that have no results yet. */
  #stepIsOpen(turn: TurnRecord): boolean {
    const last = this.#turns.turnMessages(turn.id).at(-1);
    return last?.role === "assistant" && last.content.some((part) => part.type === "tool-call");
  }

  /**
   * The step's results for history. What a tool produced is labeled untrusted (R10.11): the model
   * is told to treat it as data, and shell commands that copy from it ask. The Core's own
   * messages (denials, aborts, crash repairs, calls that never started) and the user's answers
   * to questions aren't, and neither is a tool whose output is the user's own config
   * (`trustedOutput`: steering_load).
   */
  #resultsMessage(turn: TurnRecord): HistoryMessage {
    return {
      role: "user",
      content: this.#turns.toolCallsForStep(turn.id, turn.step).map((call) => {
        const output = call.output ?? (call.status === "interrupted" ? CRASH_REPAIR_CONTENT : "aborted by user before it ran");
        const tool = this.#tools.get(call.name);
        // It ran (it was marked running first) and finished with its own result.
        const fromTool = tool !== undefined && tool.asks === undefined && tool.trustedOutput !== true && call.startedAt !== null && (call.status === "completed" || call.status === "failed");
        return { type: "tool-result" as const, callId: call.providerCallId, output: fromTool ? wrapUntrusted(output) : output, isError: call.isError ?? true };
      }),
    };
  }

  /** Validated here so a malformed message rolls back with its transition instead of poisoning every later read. */
  #append(turn: TurnRecord, message: HistoryMessage, at: string): void {
    this.#turns.appendMessage({ sessionId: turn.sessionId, turnId: turn.id, message: HistoryMessage.parse(message), at });
    // Replies are searchable (R2.11); prompts and steering messages are indexed when they arrive.
    if (message.role === "assistant") {
      const text = message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n");
      this.#turns.indexText({ sessionId: turn.sessionId, turnId: turn.id, role: "assistant", text });
    }
  }

  /**
   * The session shows the state of its oldest unfinished turn, or else its latest turn (R2.5). A
   * pending card that isn't a turn's own wait (a budget pause, a hook ask) makes it `awaiting_user`
   * too. Call inside `#tx`.
   */
  #refreshSessionStatus(sessionId: SessionId, now: string): void {
    const turns = this.#turns.listTurns(sessionId);
    const head = turns.find((turn) => this.#holds(turn)) ?? turns.at(-1);
    let status = head ? sessionStatusFor(head.state) : "idle";
    if (status !== "awaiting_user" && status !== "awaiting_review" && this.#turns.listAttention({ pending: true, sessionId, limit: 1 }).length > 0) status = "awaiting_user";
    if (this.#sessions.get(sessionId)?.status === status) return;
    this.#sessions.setStatus(sessionId, status, now);
    this.#pendingSessionStatus.set(sessionId, status);
  }

  /** One transaction; session status and steering events go out only after it commits. */
  #tx<T>(fn: () => T): T {
    let result: T;
    try {
      result = this.#turns.transaction(fn);
    } catch (error) {
      this.#pendingSessionStatus.clear();
      this.#pendingSteerEvents.length = 0;
      this.#pendingAttentionEvents.length = 0;
      throw error;
    }
    const changes = [...this.#pendingSessionStatus];
    this.#pendingSessionStatus.clear();
    const steers = this.#pendingSteerEvents.splice(0);
    const cards = this.#pendingAttentionEvents.splice(0);
    for (const [sessionId, status] of changes) this.#events.emit({ type: "session.status", data: { sessionId, status } });
    for (const steer of steers) this.#emitSteer(steer);
    for (const attention of cards) this.#events.emit({ type: "mermaide.attention", data: { attention } });
    return result;
  }

  /** Mark the turn's pending steering messages dropped. Call inside `#tx`. */
  #dropSteers(turn: TurnRecord, now: string): void {
    for (const steer of this.#turns.steersForTurn(turn.id)) {
      if (steer.status !== "pending") continue;
      if (this.#turns.settleSteer({ id: steer.id, status: "dropped", step: null, at: now })) this.#pendingSteerEvents.push({ ...steer, status: "dropped", updatedAt: now });
    }
  }

  #emitSteer(steer: SteerRecord): void {
    this.#events.emit({ type: "turn.steer", data: { sessionId: steer.sessionId, turnId: steer.turnId, steerId: steer.id, text: steer.text, status: steer.status, step: steer.step } });
  }

  #toTurn(record: TurnRecord): Turn {
    const calls = this.#turns.toolCallsForTurn(record.id);
    return {
      id: record.id,
      sessionId: record.sessionId,
      ordinal: record.ordinal,
      state: record.state,
      prompt: record.prompt,
      operationKey: record.operationKey,
      ...(record.role === undefined ? {} : { role: record.role }),
      step: record.step,
      error: record.error,
      stop: record.stop,
      ...(this.#routing ? { routing: [...this.#routing.decisions(record.id)] } : {}),
      pendingApprovals: this.#turns.pendingApprovals(record.id).flatMap((approval) => {
        const call = calls.find((candidate) => candidate.id === approval.toolCallId);
        return call ? [{ id: approval.id, toolCallId: call.id, toolName: call.name, args: call.args }] : [];
      }),
      agent: record.agent,
      model: record.model,
      effort: record.effort,
      references: record.attachments.flatMap((part) => (part.type === "reference" ? [{ kind: part.kind, label: part.label, source: part.source, ...(part.truncated === undefined ? {} : { truncated: part.truncated }) }] : [])),
      images: record.attachments.flatMap((part) => (part.type === "image" ? [{ name: part.name, mediaType: part.mediaType, bytes: base64Bytes(part.data) }] : [])),
      steers: this.#turns.steersForTurn(record.id).map(toSteer),
      reverted: record.revertedBy !== null,
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
      endedAt: record.endedAt,
    };
  }

  #mustGet(turnId: TurnId): TurnRecord {
    const turn = this.#turns.getTurn(turnId);
    if (!turn) throw new Error(`Turn ${turnId} disappeared from storage`);
    return turn;
  }

  #now(): string {
    return new Date(this.#clock()).toISOString();
  }

  #emitState(turn: TurnRecord, from: TurnState | null, reason: string | null): void {
    this.#events.emit({ type: "turn.state", data: { sessionId: turn.sessionId, turnId: turn.id, from, to: turn.state, step: turn.step, reason, ...(turn.stop ? { stop: turn.stop } : {}) } });
  }

  #emitToolCall(turn: TurnRecord, toolCallId: string, name: string, status: ToolCallStatus): void {
    this.#events.emit({ type: "turn.tool_call", data: { sessionId: turn.sessionId, turnId: turn.id, toolCallId, name, status } });
  }

  #notice(
    turn: TurnRecord,
    kind: NoticeKind,
    message: string,
    counts: { readonly attempt: number | null; readonly maxRetries: number | null; readonly delayMs: number | null } = { attempt: null, maxRetries: null, delayMs: null },
  ): void {
    this.#events.emit({ type: "turn.notice", data: { sessionId: turn.sessionId, turnId: turn.id, kind, message, ...counts } });
  }

  /** Emit `runtime.store_failure` for a StoreError or `runtime.error` for anything else. Returns true for a StoreError. */
  #reportFailure(turnId: TurnId | null, error: unknown): boolean {
    if (error instanceof StoreError) {
      this.#events.emit({ type: "runtime.store_failure", data: { turnId, kind: error.kind, code: error.code, message: error.message, action: STORE_FAILURE_ACTION } });
      return true;
    }
    // The message only: stacks carry local paths, and the event bus reaches every client.
    const message = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
    this.#events.emit({ type: "runtime.error", data: { turnId, message } });
    return false;
  }

  #onDriveError(turnId: TurnId, controller: AbortController, error: unknown): void {
    if (!controller.signal.aborted) controller.abort(new TurnAbort("store"));
    if (error instanceof JobFenceError) return;
    // What the guards saw may not have been saved; the turn continues from its last saved step.
    this.#guards.delete(turnId);
    if (this.#reportFailure(turnId, error)) {
      // The turn keeps its last saved state. Recovery picks it up once storage works again.
      this.#stalled.add(turnId);
      this.#scheduleStallRetry();
      return;
    }
    // A bug, not an outage. Fail the turn with the message so it doesn't sit in a running state.
    try {
      const turn = this.#mustGet(turnId);
      if (canTransition(turn.state, "failed")) this.#fail(turn, `Internal error: ${error instanceof Error ? error.message : String(error)}`, "");
    } catch (secondary) {
      if (this.#reportFailure(turnId, secondary)) {
        this.#stalled.add(turnId);
        this.#scheduleStallRetry();
      }
    }
  }

  /** Run a public operation, turning a storage failure into an error value and an event. */
  #guard<T>(run: () => Result<T, EngineError>): Result<T, EngineError> {
    try {
      return run();
    } catch (error) {
      if (error instanceof AuditUnavailable) return err({kind:"unavailable",message:error.message});
      if (error instanceof JobFenceError) return err({kind:"conflict",message:error.message});
      if (error instanceof StoreError) {
        this.#reportFailure(null, error);
        return err({ kind: "storage", message: error.message });
      }
      throw error;
    }
  }
}

/** The texts of a history that can hold untrusted content: message text and tool results. */
function* historyTexts(history: readonly HistoryMessage[]): Iterable<string> {
  for (const message of history) {
    for (const part of message.content) {
      if (part.type === "text") yield part.text;
      else if (part.type === "tool-result") yield part.output;
    }
  }
}
