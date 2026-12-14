import { z } from "zod";
import { BudgetStatus } from "./budgets.ts";

/** Version of the IDE ↔ Core protocol. Clients refuse to attach to a Core outside their supported range. */
export const PROTOCOL_VERSION = 1;

export const ErrorCode = z.enum(["bad_request", "unauthorized", "forbidden", "not_found", "conflict", "locked", "too_many_requests", "unavailable", "bad_gateway", "internal"]);
export type ErrorCode = z.infer<typeof ErrorCode>;

export const ErrorResponse = z
  .object({
    error: z.object({
      code: ErrorCode,
      message: z.string(),
    }),
  })
  .meta({ id: "ErrorResponse" });
export type ErrorResponse = z.infer<typeof ErrorResponse>;

export const HealthResponse = z
  .object({
    healthy: z.literal(true),
    version: z.string(),
    protocol: z.number().int().positive(),
  })
  .meta({ id: "HealthResponse" });
export type HealthResponse = z.infer<typeof HealthResponse>;

export const CoreStatus = z
  .object({
    version: z.string(),
    protocol: z.number().int().positive(),
    pid: z.number().int().positive(),
    workspace: z.string(),
    workspaceHash: z.string().regex(/^[0-9a-f]{32}$/),
    startedAt: z.iso.datetime(),
  })
  .meta({ id: "CoreStatus" });
export type CoreStatus = z.infer<typeof CoreStatus>;

/** Why the OS sandbox is off (R10.10). The IDE shows each as a localized reason. */
export const SandboxOffReason = z.enum(["disabled", "windows", "platform_unsupported", "arch_unsupported", "sandbox_exec_missing", "sandbox_exec_failed", "bwrap_missing", "bwrap_failed"]).meta({ id: "SandboxOffReason" });
export type SandboxOffReason = z.infer<typeof SandboxOffReason>;
/** Why Landlock, the Linux sandbox's second filesystem layer, is off while bubblewrap and seccomp still apply. */
export const LandlockOffReason = z.enum(["disabled", "helper_missing", "kernel_unsupported", "abi_too_old", "helper_failed"]).meta({ id: "LandlockOffReason" });
export type LandlockOffReason = z.infer<typeof LandlockOffReason>;
export const LandlockStatus = z
  .discriminatedUnion("state", [
    z.object({ state: z.literal("on"), abi: z.number().int().min(1) }),
    z.object({ state: z.literal("off"), reason: LandlockOffReason, detail: z.string().nullable() }),
  ])
  .meta({ id: "LandlockStatus" });
export type LandlockStatus = z.infer<typeof LandlockStatus>;
/** Whether commands run in the OS sandbox (R10.4, R10.10). When it's off, hard floors and approvals still apply. */
export const SandboxStatus = z
  .object({
    available: z.boolean(),
    mechanism: z.enum(["seatbelt", "bubblewrap"]).nullable(),
    reason: SandboxOffReason.nullable(),
    /** The probe's error, when there is one (English, from the OS). */
    detail: z.string().nullable(),
    /** The layers in use: `seatbelt`, or `bubblewrap`, `landlock`, `seccomp`; then `egress-proxy`. */
    layers: z.array(z.string()),
    /** On Linux with bubblewrap: Landlock on (with the kernel's ABI) or off (and why; the sandbox still runs without it). Null elsewhere. */
    landlock: LandlockStatus.nullable(),
  })
  .meta({ id: "SandboxStatus" });
export type SandboxStatus = z.infer<typeof SandboxStatus>;
/**
 * A per-launch Core token: at least 256 bits of base64url (43+ characters). The IDE generates it
 * and passes it in MERMAIDE_CORE_TOKEN.
 */
export const TOKEN_PATTERN = /^[A-Za-z0-9_-]{43,512}$/;
/** The one line `mermaide serve --handshake` prints on stdout once it's listening. */
export const Handshake = z
  .object({
    port: z.number().int().min(1).max(65_535),
    version: z.string(),
    protocol: z.number().int().positive(),
    pid: z.number().int().positive(),
  })
  .strict()
  .meta({ id: "Handshake" });
export type Handshake = z.infer<typeof Handshake>;

/**
 * `~/.mermaide/data/run/<workspace-hash>.json`, mode 0600. The handshake plus what a CLI needs
 * to find and check the Core. It stores a hash of the token, never the token.
 */
export const RunFile = Handshake.extend({
  owner: z.literal("daemon").optional(),
  workspace: z.string(),
  workspaceHash: z.string().regex(/^[0-9a-f]{32}$/),
  tokenSha256: z.string().regex(/^[0-9a-f]{64}$/),
  startedAt: z.iso.datetime(),
}).meta({ id: "RunFile" });
export type RunFile = z.infer<typeof RunFile>;

/** Sent instead of a replay when the client's Last-Event-ID can't be served; the client refetches snapshots. */
export const StreamReset = z
  .object({
    reason: z.enum(["gap", "other_core", "malformed"]),
    epoch: z.string(),
    oldestSeq: z.number().int().nonnegative().nullable(),
    lastSeq: z.number().int().nonnegative(),
  })
  .meta({ id: "StreamReset" });
export type StreamReset = z.infer<typeof StreamReset>;

/** `kind:id`, for example `provider:openai` or `mcp:github:oauth`. Names aren't secret. */
export const SecretName = z.string().regex(/^[a-z][a-z0-9-]{0,31}:[A-Za-z0-9._@:/-]{1,200}$/, "a secret name like provider:openai");
export const SecretParams = z.object({ name: SecretName });
export const PutSecretRequest = z.object({ value: z.string().min(1).max(16_384) }).strict().meta({ id: "PutSecretRequest" });
export const SecretList = z.object({ names: z.array(SecretName) }).meta({ id: "SecretList" });
export const SecretStored = z.object({ name: SecretName }).meta({ id: "SecretStored" });
export const SecretDeleted = z.object({ name: SecretName, existed: z.boolean() }).meta({ id: "SecretDeleted" });

const catalogRate = z.number().min(0);
export const CatalogModelSummary = z
  .object({
    id: z.string(),
    provider: z.string(),
    layer: z.enum(["bundled", "feed", "user"]),
    displayName: z.string().optional(),
    contextWindow: z.number().int().optional(),
    maxOutput: z.number().int().optional(),
    status: z.enum(["active", "preview", "deprecated"]).optional(),
    local: z.boolean().optional(),
    price: z.object({ input: catalogRate, output: catalogRate, cacheRead: catalogRate.optional(), cacheWrite5m: catalogRate.optional(), cacheWrite1h: catalogRate.optional(), reasoning: catalogRate.optional() }).optional(),
    hasSchedule: z.boolean(),
    hasCliffs: z.boolean(),
    capabilities: z.object({ tools: z.union([z.boolean(), z.literal("unknown")]).optional(), vision: z.union([z.boolean(), z.literal("unknown")]).optional(), reasoning: z.array(z.string()).optional() }).optional(),
  })
  .meta({ id: "CatalogModelSummary" });
export type CatalogModelSummary = z.infer<typeof CatalogModelSummary>;
export const CatalogModelList = z.object({ layers: z.array(z.enum(["bundled", "feed", "user"])), models: z.array(CatalogModelSummary) }).meta({ id: "CatalogModelList" });
export const CatalogRefreshResult = z
  .object({ status: z.enum(["updated", "skipped", "failed"]), reason: z.string().nullable(), priceChanges: z.number().int().nonnegative() })
  .meta({ id: "CatalogRefreshResult" });

export const SessionId = z
  .string()
  .regex(/^ses_[0-9a-z]{26}$/, "a session id (ses_ followed by 26 characters)")
  .brand<"SessionId">();
export type SessionId = z.infer<typeof SessionId>;

export const TurnId = z
  .string()
  .regex(/^trn_[0-9a-z]{26}$/, "a turn id (trn_ followed by 26 characters)")
  .brand<"TurnId">();
export type TurnId = z.infer<typeof TurnId>;

/**
 * A rewind the session can still undo (R11.2): the files were restored to before `turnId`, and
 * that turn and the ones after it are hidden. Sending the next message makes it final.
 */
/** The session and `task` tool call a subagent's session belongs to (R9.2). */
export const SessionParent = z.object({ sessionId: SessionId, toolCallId: z.string() }).meta({ id: "SessionParent" });
export type SessionParent = z.infer<typeof SessionParent>;

export const SessionRevert = z
  .object({
    /** The first turn it hid. */
    turnId: TurnId,
    /** Workspace-relative files it restored. */
    files: z.array(z.string()),
    createdAt: z.iso.datetime(),
  })
  .meta({ id: "SessionRevert" });
export type SessionRevert = z.infer<typeof SessionRevert>;

export const SessionType = z.enum(["vibe", "spec-feature", "spec-bugfix", "spec-quick", "plan"]);
export const SessionMode = z.enum(["autopilot", "supervised"]);
/**
 * A session's status (R2.5), derived from its turns: `idle` before its first turn, then the state
 * of its oldest unfinished turn, or else of its latest one. `awaiting_user` and `awaiting_review`
 * are "waiting on you"; a pending attention card (a budget pause, a hook ask) also makes a working
 * session `awaiting_user`.
 */
export const SessionStatus = z.enum(["idle", "working", "awaiting_user", "awaiting_review", "completed", "failed", "interrupted"]);
export type SessionStatus = z.infer<typeof SessionStatus>;

/** Reasoning effort levels, as the catalog's `capabilities.reasoning` lists them (R2.10). */
export const ReasoningEffort = z.enum(["low", "medium", "high", "xhigh", "max"]);
export type ReasoningEffort = z.infer<typeof ReasoningEffort>;

/** A catalog model id, `provider/model`. */
export const ModelRef = z.string().max(200).regex(/^[a-z0-9][a-z0-9._-]*\/[A-Za-z0-9][A-Za-z0-9._:/-]*$/, "provider/model");

/** An agent name: a built-in agent (`build`, `plan`) or, from task 10.3, a custom one. */
export const AgentName = z.string().regex(/^[a-z][a-z0-9-]{0,39}$/, "an agent name, for example build");

/** Where a session's title came from: the placeholder, generated from the first prompt, or the user's rename. */
export const TitleSource = z.enum(["default", "auto", "user"]);

export const Session = z
  .object({
    id: SessionId,
    title: z.string(),
    titleSource: TitleSource,
    type: SessionType,
    mode: SessionMode,
    status: SessionStatus,
    pinned: z.boolean(),
    /** The model new turns use; null means the `default` role's chain. */
    model: ModelRef.nullable(),
    /** The reasoning effort new turns ask for; null means the provider's default. */
    effort: ReasoningEffort.nullable(),
    /** The agent new turns run as (R9.3). */
    agent: AgentName,
    /** A rewind "Undo restore" can still take back, or null. */
    revert: SessionRevert.nullable().default(null),
    /** For a subagent's session (R9.2): the session and `task` call that started it. Null otherwise. */
    parent: SessionParent.nullable().default(null),
    createdAt: z.iso.datetime(),
    updatedAt: z.iso.datetime(),
  })
  .meta({ id: "Session" });
export type Session = z.infer<typeof Session>;

export const CreateSessionRequest = z
  .object({
    title: z.string().trim().min(1).max(200).optional(),
    type: SessionType.default("vibe"),
    mode: SessionMode.default("autopilot"),
    model: ModelRef.nullable().optional(),
    effort: ReasoningEffort.nullable().optional(),
    agent: AgentName.optional(),
  })
  .strict()
  .meta({ id: "CreateSessionRequest" });
export type CreateSessionRequest = z.input<typeof CreateSessionRequest>;

/** Rename, pin, or change what the session's next turns use. A new model or agent never touches history. */
export const UpdateSessionRequest = z
  .object({
    title: z.string().trim().min(1).max(200).optional(),
    pinned: z.boolean().optional(),
    model: ModelRef.nullable().optional(),
    effort: ReasoningEffort.nullable().optional(),
    agent: AgentName.optional(),
    /** Autopilot or Supervised (R2.3, R2.4). Applies from the next turn that finishes; a turn already awaiting review keeps waiting. */
    mode: SessionMode.optional(),
  })
  .strict()
  .refine((value) => Object.keys(value).length > 0, "nothing to change")
  .meta({ id: "UpdateSessionRequest" });
export type UpdateSessionRequest = z.input<typeof UpdateSessionRequest>;

export const SessionList = z.object({ sessions: z.array(Session) }).meta({ id: "SessionList" });
export type SessionList = z.infer<typeof SessionList>;

export const SessionParams = z.object({ id: SessionId });

/** An agent the session can run as. */
export const AgentSummary = z
  .object({
    name: AgentName,
    description: z.string(),
    builtIn: z.boolean(),
    /** Which tools it may use: every tool, or only read-only ones. */
    tools: z.enum(["all", "read-only"]),
  })
  .meta({ id: "AgentSummary" });
export type AgentSummary = z.infer<typeof AgentSummary>;
export const AgentList = z.object({ agents: z.array(AgentSummary) }).meta({ id: "AgentList" });
export type AgentList = z.infer<typeof AgentList>;

/** A user-prompt template from the prompt library (R35.2, R35.3), with `{{placeholders}}` the IDE fills in. */
export const PromptTemplate = z
  .object({
    /** The module ID, for example `editor/explain`. */
    id: z.string().regex(/^[a-z0-9-]+(?:\/[a-z0-9-]+)*$/),
    version: z.string().min(1),
    text: z.string().min(1),
  })
  .meta({ id: "PromptTemplate" });
export type PromptTemplate = z.infer<typeof PromptTemplate>;
export const PromptTemplateList = z.object({ templates: z.array(PromptTemplate) }).meta({ id: "PromptTemplateList" });
export type PromptTemplateList = z.infer<typeof PromptTemplateList>;

/** Single-use approval capability. Random, never derived from a provider's tool-call id. */
export const ApprovalId = z
  .string()
  .regex(/^apr_[0-9a-f]{32}$/, "an approval id (apr_ followed by 32 hex characters)")
  .brand<"ApprovalId">();
export type ApprovalId = z.infer<typeof ApprovalId>;

/** The turn state machine (design: "Turn state machine and crash safety"). */
export const TurnState = z.enum([
  "queued",
  "preparing",
  "calling_model",
  "running_tools",
  "awaiting_user",
  "awaiting_review",
  "completed",
  "failed",
  "interrupted",
]);
export type TurnState = z.infer<typeof TurnState>;

export const PendingApproval = z
  .object({
    id: ApprovalId,
    toolCallId: z.string(),
    toolName: z.string(),
    args: z.unknown(),
  })
  .meta({ id: "PendingApproval" });
export type PendingApproval = z.infer<typeof PendingApproval>;

/** The `#` context references the chat supports (R2.6). The IDE resolves each one before sending. */
export const ReferenceKind = z.enum(["file", "folder", "problems", "terminal", "git-diff", "spec"]);
export type ReferenceKind = z.infer<typeof ReferenceKind>;

export const MAX_REFERENCES = 20;
/** What one reference may hold, and all of a message's references together (about 50k tokens). */
export const MAX_REFERENCE_CHARS = 100_000;
export const MAX_REFERENCE_TOTAL_CHARS = 200_000;
export const MAX_IMAGES = 4;
/** 2 MiB of image data, base64-encoded. */
export const MAX_IMAGE_BASE64_CHARS = 2_796_204;
export const ImageMediaType = z.enum(["image/png", "image/jpeg", "image/gif", "image/webp"]);
export type ImageMediaType = z.infer<typeof ImageMediaType>;

/** A resolved `#` reference, with its source, as it's stored and sent to the model. */
export const ReferencePart = z.object({
  type: z.literal("reference"),
  kind: ReferenceKind,
  /** What the chat shows, for example `#File src/main.ts`. */
  label: z.string().min(1).max(200),
  /** Where the content came from: a workspace-relative path, a terminal name, a spec id. */
  source: z.string().min(1).max(2000),
  /** File sources admitted before collecting an aggregate Git diff or diagnostics reference. */
  paths: z.array(z.string().min(1).max(2000)).max(10_000).optional(),
  text: z.string().max(MAX_REFERENCE_CHARS),
  /** The IDE cut the content to fit. */
  truncated: z.boolean().optional(),
});
export type ReferencePart = z.infer<typeof ReferencePart>;

export const ImagePart = z.object({
  type: z.literal("image"),
  name: z.string().min(1).max(200),
  mediaType: ImageMediaType,
  data: z.base64().max(MAX_IMAGE_BASE64_CHARS),
});
export type ImagePart = z.infer<typeof ImagePart>;

export const ReferenceSummary = ReferencePart.omit({ type: true, text: true }).meta({ id: "ReferenceSummary" });
export const ImageSummary = z.object({ name: z.string(), mediaType: ImageMediaType, bytes: z.number().int().nonnegative() }).meta({ id: "ImageSummary" });

export const SteerId = z
  .string()
  .regex(/^stq_[0-9a-z]{26}$/, "a steering message id (stq_ followed by 26 characters)")
  .brand<"SteerId">();
export type SteerId = z.infer<typeof SteerId>;

/**
 * A steering message's result (R2.9). `pending` waits for the turn's next tool boundary;
 * `injected` reached the model at `step`; `dropped` never did, because the turn ended first.
 */
export const SteerStatus = z.enum(["pending", "injected", "dropped"]);
export type SteerStatus = z.infer<typeof SteerStatus>;

export const Steer = z
  .object({
    id: SteerId,
    sessionId: SessionId,
    turnId: TurnId,
    text: z.string(),
    status: SteerStatus,
    /** The model step it was injected before; null until then. */
    step: z.number().int().positive().nullable(),
    createdAt: z.iso.datetime(),
    updatedAt: z.iso.datetime(),
  })
  .meta({ id: "Steer" });
export type Steer = z.infer<typeof Steer>;

/**
 * The loop guards (R2.7): too many read-only calls in a row (the churn breaker), a repeating
 * cycle of identical tool calls, repeating streamed text, and the periodic model check.
 */
export const LoopGuard = z.enum(["read_only_churn", "tool_cycle", "repeated_text", "model_check"]);
export type LoopGuard = z.infer<typeof LoopGuard>;

/** What the agent did in a turn before it was stopped, for the summary card. */
export const TurnWorkSummary = z
  .object({
    /** Model calls the turn made. */
    modelCalls: z.number().int().nonnegative(),
    /** Tool calls it asked for, and how many of them were read-only. */
    toolCalls: z.number().int().nonnegative(),
    readOnlyCalls: z.number().int().nonnegative(),
    /** The most used tools, most first. */
    tools: z.array(z.object({ name: z.string(), calls: z.number().int().positive() })).max(10),
    /** Files its tool calls changed (the first 50), and how many there were in all. */
    editedFiles: z.array(z.string()).max(50),
    editedFileCount: z.number().int().nonnegative(),
  })
  .meta({ id: "TurnWorkSummary" });
export type TurnWorkSummary = z.infer<typeof TurnWorkSummary>;

/**
 * Why the Core stopped a turn on its own, shown as a summary card in the chat. A turn with a
 * stop ends `failed`, with `error` saying the same in English.
 */
export const TurnStop = z
  .discriminatedUnion("kind", [
    z.object({
      kind: z.literal("loop_guard"),
      /** The guard that stopped the turn. It had warned the model once before. */
      guard: LoopGuard,
      /** For `read_only_churn`: read-only calls in a row. Otherwise null. */
      readOnlyStreak: z.number().int().nonnegative().nullable(),
      /** For `tool_cycle`: the repeated tool. Otherwise null. */
      tool: z.string().nullable(),
      /** What the guard saw, in English: the repeated call or text, or the model check's reason. */
      detail: z.string().max(2000),
      summary: TurnWorkSummary,
    }),
  ])
  .meta({ id: "TurnStop" });
export type TurnStop = z.infer<typeof TurnStop>;

export const RoutingAlternative = z.object({
  rateLimited: z.boolean().optional(),
  model: ModelRef,
  available: z.boolean(),
  estimatedCost: z.number().nonnegative().nullable(),
  expectedSuccess: z.number().min(0).max(1).optional(),
  cliff: z.boolean().optional(),
  coldCost: z.number().nonnegative().nullable().optional(),
});
export const RoutingDecision = z.object({
  id: z.string().min(1).max(300),
  sessionId: SessionId,
  turnId: TurnId,
  step: z.number().int().nonnegative(),
  model: ModelRef,
  role: z.string().min(1).max(100),
  reason: z.string().min(1).max(100),
  estimatedCost: z.number().nonnegative().nullable(),
  alternatives: z.array(RoutingAlternative),
  taskClass: z.string().min(1).max(150).optional(),
  expectedSuccess: z.number().min(0).max(1).optional(),
  at: z.iso.datetime(),
}).meta({ id: "RoutingDecision" });
export type RoutingDecision = z.infer<typeof RoutingDecision>;

/** Durable internal state. Kept separate from the public decision projection. */
export const ModelRoutingState = z.object({
  key: z.string().min(1).max(250),
  sessionId: SessionId,
  kind: z.enum(["turn", "task", "subagent"]),
  role: z.string().min(1).max(100),
  model: ModelRef,
  pinned: z.boolean(),
  checkpoint: z.boolean(),
  pending: z.enum(["verification", "repeated-edits", "file-growth"]).nullable(),
  failures: z.number().int().nonnegative(),
  edits: z.custom<Record<string, number>>((value) => typeof value === "object" && value !== null && !Array.isArray(value) && Object.values(value).every((count) => typeof count === "number" && Number.isSafeInteger(count) && count >= 0)),
  files: z.array(z.string()),
  completed: z.array(z.string()),
  seen: z.record(z.string(), z.literal(true)),
  usable: z.array(ModelRef),
  configuredChain: z.array(ModelRef).default([]),
  limits: z.object({ escalateAfterFailures: z.number().int().positive(), maxFilesBeforeEscalate: z.number().int().positive() }),
  sequence: z.number().int().nonnegative(),
  turnId: TurnId.nullable(),
  step: z.number().int().nonnegative(),
  inputTokens: z.number().nonnegative().nullable(),
  expectedOutputTokens: z.number().nonnegative().nullable(),
  auto: z.object({ taskClass: z.string().min(1).max(150), cacheAware: z.boolean() }).strict().optional(),
}).strict();
export type ModelRoutingState = z.infer<typeof ModelRoutingState>;

export const Turn = z
  .object({
    id: TurnId,
    sessionId: SessionId,
    ordinal: z.number().int().positive(),
    state: TurnState,
    prompt: z.string(),
    operationKey: z.string().nullable(),
    step: z.number().int().nonnegative(),
    error: z.string().nullable(),
    /** Why the Core stopped the turn on its own (a loop guard), or null. */
    stop: TurnStop.nullable().default(null),
    pendingApprovals: z.array(PendingApproval),
    role: z.string().regex(/^[a-z][a-z0-9-]*$/).max(200).optional(),
    routing: z.array(RoutingDecision).optional(),
    agent: AgentName,
    model: ModelRef.nullable(),
    effort: ReasoningEffort.nullable(),
    references: z.array(ReferenceSummary),
    images: z.array(ImageSummary),
    steers: z.array(Steer),
    /** Hidden by "Restore to here" (R11.2): out of the model's history and the chat. */
    reverted: z.boolean().default(false),
    createdAt: z.iso.datetime(),
    updatedAt: z.iso.datetime(),
    endedAt: z.iso.datetime().nullable(),
  })
  .meta({ id: "Turn" });
export type Turn = z.infer<typeof Turn>;

/** Bounded assistant text for small clients; excludes other turns, tool output and reasoning. */
export const TurnResultPreview = z.object({ turnId: TurnId, sessionId: SessionId, state: TurnState, text: z.string().max(1300), truncated: z.boolean(), reverted: z.boolean() }).strict().meta({ id: "TurnResultPreview" });
export type TurnResultPreview = z.infer<typeof TurnResultPreview>;

/**
 * Operation keys make turn submission idempotent: the same key in the same session
 * returns the turn it created. Rules from Codewhale `validate_runtime_turn_operation_key`.
 */
export const OperationKey = z
  .string()
  .min(1, "operationKey cannot be empty")
  .refine((value) => new TextEncoder().encode(value).length <= 128, "operationKey cannot exceed 128 UTF-8 bytes")
  .refine((value) => value.trim() === value, "operationKey cannot have leading or trailing whitespace")
  .refine((value) => !/\p{Cc}/u.test(value), "operationKey cannot contain control characters");

export const CreateTurnRequest = z
  .object({
    prompt: z.string().min(1).max(1_000_000),
    operationKey: OperationKey.optional(),
    /** Resolved `#` references (R2.6), sent to the model after the prompt. */
    references: z.array(ReferencePart).max(MAX_REFERENCES).optional(),
    /** Image attachments (R2.6). */
    images: z.array(ImagePart).max(MAX_IMAGES).optional(),
    /** Overrides the session defaults for this turn only. */
    role: z.string().regex(/^[a-z][a-z0-9-]*$/).max(200).optional(),
    agent: AgentName.optional(),
    model: ModelRef.nullable().optional(),
    effort: ReasoningEffort.nullable().optional(),
  })
  .strict()
  .refine((body) => (body.references ?? []).reduce((total, reference) => total + reference.text.length, 0) <= MAX_REFERENCE_TOTAL_CHARS, {
    message: `references may hold ${MAX_REFERENCE_TOTAL_CHARS} characters together`,
    path: ["references"],
  })
  .meta({ id: "CreateTurnRequest" });
export type CreateTurnRequest = z.input<typeof CreateTurnRequest>;

/**
 * Steer the session's running turn (R2.9): the text reaches the model at the turn's next tool
 * boundary. With no turn running, the Core answers 409, and the client queues a turn instead.
 */
export const SteerRequest = z
  .object({
    prompt: z.string().min(1).max(100_000),
    operationKey: OperationKey.optional(),
  })
  .strict()
  .meta({ id: "SteerRequest" });
export type SteerRequest = z.input<typeof SteerRequest>;

/** Auto is a submission action, bound to the turn observed by its owning host. */
export const AutoSendRequest = z.object({
  expectedTurnId: TurnId.nullable(),
  input: CreateTurnRequest,
}).strict().meta({ id: "AutoSendRequest" });
export type AutoSendRequest = z.input<typeof AutoSendRequest>;
export const AutoSendResult = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("queued"), turn: Turn }),
  z.object({ kind: z.literal("steered"), steer: Steer }),
]).meta({ id: "AutoSendResult" });
export type AutoSendResult = z.infer<typeof AutoSendResult>;

export const TurnList = z.object({ turns: z.array(Turn) }).meta({ id: "TurnList" });
export type TurnList = z.infer<typeof TurnList>;
export const TurnParams = z.object({ id: TurnId });
export const ApprovalParams = z.object({ id: ApprovalId });

export const ApprovalDecisionRequest = z
  .object({ decision: z.enum(["allow", "deny"]) })
  .strict()
  .meta({ id: "ApprovalDecisionRequest" });
export type ApprovalDecisionRequest = z.infer<typeof ApprovalDecisionRequest>;

/**
 * Decide a Supervised turn's changes as a whole (R2.3). Task 3.5 adds per-hunk decisions; once
 * every hunk is decided it finishes the review through the same path.
 */
export const ReviewDecision = z.enum(["approve", "reject"]);
export type ReviewDecision = z.infer<typeof ReviewDecision>;
export const ReviewDecisionRequest = z.object({ decision: ReviewDecision }).strict().meta({ id: "ReviewDecisionRequest" });
export type ReviewDecisionRequest = z.infer<typeof ReviewDecisionRequest>;

// ── Change review and checkpoints (R1.7, R11) ───────────────────────────────────

export const HunkId = z.string().regex(/^h_[0-9a-f]{20}$/, "a hunk id (h_ followed by 20 hex characters)");
export type HunkId = z.infer<typeof HunkId>;

/**
 * One reviewable change in a file: a text hunk with its diff lines (prefixed ` `, `+`, or `-`),
 * or a `whole` change (binary content, a symlink, a mode change, an empty file) that is kept or
 * undone as a whole file. Positions follow git: 1-based, and a zero-length range starts at the
 * line before it.
 */
export const ReviewHunk = z
  .object({
    id: HunkId,
    whole: z.boolean(),
    oldStart: z.number().int().nonnegative(),
    oldLines: z.number().int().nonnegative(),
    newStart: z.number().int().nonnegative(),
    newLines: z.number().int().nonnegative(),
    lines: z.array(z.string()),
  })
  .meta({ id: "ReviewHunk" });
export type ReviewHunk = z.infer<typeof ReviewHunk>;

export const ReviewFile = z
  .object({
    /** Workspace-relative, forward slashes. */
    path: z.string(),
    status: z.enum(["added", "deleted", "modified"]),
    binary: z.boolean(),
    additions: z.number().int().nonnegative(),
    deletions: z.number().int().nonnegative(),
    /** The hunks still to review; accepted ones have moved into the review base. */
    hunks: z.array(ReviewHunk),
  })
  .meta({ id: "ReviewFile" });
export type ReviewFile = z.infer<typeof ReviewFile>;

/**
 * A turn's changes still to review: each file it edited, diffed from its review base (the
 * turn's checkpoint, plus what the user accepted since) to what's on disk now.
 */
export const TurnChanges = z
  .object({
    sessionId: SessionId,
    turnId: TurnId,
    ordinal: z.number().int().positive(),
    /** The turn's prompt, cut to 200 characters. */
    prompt: z.string(),
    state: TurnState,
    /** Whether the turn has a checkpoint. Without one its changes can't be reviewed or undone. */
    checkpoint: z.boolean(),
    files: z.array(ReviewFile),
    /** Files the turn changed that its checkpoint can't hold (ignored, or too large); review leaves them alone. */
    skipped: z.array(z.string()),
    /** Hunks still to review, over every file. */
    pending: z.number().int().nonnegative(),
  })
  .meta({ id: "TurnChanges" });
export type TurnChanges = z.infer<typeof TurnChanges>;

export const SessionChanges = z.object({ sessionId: SessionId, turns: z.array(TurnChanges) }).meta({ id: "SessionChanges" });
export type SessionChanges = z.infer<typeof SessionChanges>;

export const ReviewTurnParams = z.object({ id: SessionId, turn: TurnId });
export const ReviewHunkParams = z.object({ id: SessionId, turn: TurnId, hunk: HunkId });
export const SnapshotFileQuery = z.object({ path: z.string().min(1).max(4096) }).strict().meta({ id: "SnapshotFileQuery" });
/** A file's review base: the left side of the review diff. */
export const SnapshotFile = z
  .object({ path: z.string(), exists: z.boolean(), binary: z.boolean(), content: z.string() })
  .meta({ id: "SnapshotFile" });
export type SnapshotFile = z.infer<typeof SnapshotFile>;

/** "Restore to here" (R11.2): put the files back as they were before `turnId`, and hide it and every later turn. */
export const RevertRequest = z.object({ turnId: TurnId }).strict().meta({ id: "RevertRequest" });
export type RevertRequest = z.infer<typeof RevertRequest>;

// ── Todo lists (the `todo` tool) ─────────────────────────────────────────────────

export const TodoStatus = z.enum(["pending", "in_progress", "completed", "cancelled"]);
export type TodoStatus = z.infer<typeof TodoStatus>;
export const TodoItem = z.object({ id: z.string().min(1).max(64), content: z.string().min(1).max(2000), status: TodoStatus }).meta({ id: "TodoItem" });
export type TodoItem = z.infer<typeof TodoItem>;
/** A session's todo list, as the agent last wrote it. `updatedAt` is null before it wrote one. */
export const TodoList = z.object({ sessionId: SessionId, items: z.array(TodoItem), updatedAt: z.iso.datetime().nullable() }).meta({ id: "TodoList" });
export type TodoList = z.infer<typeof TodoList>;
/** The SSE event after the agent changed a session's todo list. Its data is a `TodoList`. */
export const TODOS_EVENT = "session.todos";

// ── Prompt assembly (R4, R17.6): the system prompt's sections and their token counts ─

/**
 * Where a section sits in the cache-stable system prompt (design: "Cache-stable prompt layout"),
 * from least to most likely to change: the agent's prompt (identity, tools, safety), the rules
 * (precedence and reply language), always steering, the auto-steering index, the AGENTS.md chain,
 * the skill and pearl indexes, memory, then fileMatch and manual steering.
 */
export const PromptSlot = z.enum(["agent", "rules", "steering-always", "steering-index", "agents-md", "skill-index", "pearl-index", "memory", "steering-turn", "skill-active"]);
export type PromptSlot = z.infer<typeof PromptSlot>;
export const PromptSectionSummary = z
  .object({
    id: z.string(),
    slot: PromptSlot,
    label: z.string(),
    /**
     * The file it came from (workspace-relative, `~/…`, or absolute); null for built-in text. A
     * prompt-library agent's section lists its module files in the Core's library, comma-separated
     * (`prompts/variants/anthropic/workflows/spec-requirements.md, prompts/base/safety.md`).
     */
    source: z.string().nullable(),
    /** In the cached prefix: it doesn't depend on the turn's prompt or file set. */
    stable: z.boolean(),
    /** Estimated tokens ("approx."; no provider count endpoint is used yet). */
    tokens: z.number().int().nonnegative(),
  })
  .meta({ id: "PromptSectionSummary" });
export type PromptSectionSummary = z.infer<typeof PromptSectionSummary>;
/**
 * The system prompt a session's last model call used, section by section, or (before any call
 * since the Core started) a preview built from the session's agent and file set.
 */
/** Whole-request context usage; section totals below still describe only the system prompt. */
export const PromptContextBudget = z.object({
  model: ModelRef.nullable(),
  inputTokens: z.number().int().nonnegative(),
  window: z.number().int().positive().nullable(),
  expectedOutputTokens: z.number().int().nonnegative(),
  thresholdTokens: z.number().int().nonnegative().nullable(),
  providerInputTokens: z.number().int().nonnegative().nullable().optional(),
}).strict().meta({ id: "PromptContextBudget" });
export type PromptContextBudget = z.infer<typeof PromptContextBudget>;
export const SESSION_CONTEXT_EVENT = "session.context";
export const SessionContextEvent = z.object({ sessionId: SessionId }).strict().meta({ id: "SessionContextEvent" });
export type SessionContextEvent = z.infer<typeof SessionContextEvent>;

export const PromptContext = z
  .object({
    sessionId: SessionId,
    turnId: TurnId.nullable(),
    step: z.number().int().nullable(),
    estimate: z.literal("approx"),
    sections: z.array(PromptSectionSummary),
    memory: z.object({enabled:z.boolean(),usedBytes:z.number().int().nonnegative(),limitBytes:z.number().int().nonnegative(),entries:z.number().int().nonnegative()}).strict().optional(),
    budget: PromptContextBudget.optional(),
    totals: z.object({ stable: z.number().int().nonnegative(), turn: z.number().int().nonnegative(), total: z.number().int().nonnegative() }),
    /** Sections that couldn't be built (a steering file that can't be read), in English. */
    problems: z.array(z.string()),
    at: z.iso.datetime().nullable(),
  })
  .meta({ id: "PromptContext" });
export type PromptContext = z.infer<typeof PromptContext>;

// ── Project setup (R4.6, `/init`) ─────────────────────────────────────────────────

/** The documents project setup drafts: three steering files and the root AGENTS.md. */
export const ProjectSetupDocument = z.enum(["product", "tech", "structure", "agents"]);
export type ProjectSetupDocument = z.infer<typeof ProjectSetupDocument>;
/**
 * Where one document goes. An existing workspace file is updated in place, whether it's in
 * `.mermaide/steering/` or read through a connector (`.kiro/steering/`); otherwise it's new.
 */
export const ProjectSetupTarget = z
  .object({
    document: ProjectSetupDocument,
    /** Workspace-relative, forward slashes. */
    path: z.string().min(1).max(4096),
    exists: z.boolean(),
    /** The connector the existing file is read through (`kiro`), or null for Mermaide's own files and new ones. */
    connector: z.string().max(64).nullable(),
  })
  .meta({ id: "ProjectSetupTarget" });
export type ProjectSetupTarget = z.infer<typeof ProjectSetupTarget>;
export const StartProjectSetupRequest = z
  .object({
    model: ModelRef.nullable().optional(),
    effort: ReasoningEffort.nullable().optional(),
  })
  .strict()
  .meta({ id: "StartProjectSetupRequest" });
export type StartProjectSetupRequest = z.input<typeof StartProjectSetupRequest>;
/** A started setup: its Supervised session, the first turn, and the four targets. */
export const ProjectSetup = z
  .object({
    session: Session,
    turn: Turn,
    targets: z.array(ProjectSetupTarget).length(4),
  })
  .meta({ id: "ProjectSetup" });
export type ProjectSetup = z.infer<typeof ProjectSetup>;

// ── Diagnostics (R33.5): forwarded from Code-OSS, or from the headless LSP client ─

export const DiagnosticSeverity = z.enum(["error", "warning", "information", "hint"]);
export type DiagnosticSeverity = z.infer<typeof DiagnosticSeverity>;
/** One diagnostic. Lines and characters count from 0, as in LSP and the VS Code API. */
export const Diagnostic = z
  .object({
    severity: DiagnosticSeverity,
    message: z.string().max(4000),
    source: z.string().max(200).nullable().default(null),
    code: z.string().max(200).nullable().default(null),
    range: z.object({ startLine: z.number().int().min(0), startCharacter: z.number().int().min(0), endLine: z.number().int().min(0), endCharacter: z.number().int().min(0) }),
  })
  .meta({ id: "Diagnostic" });
export type Diagnostic = z.infer<typeof Diagnostic>;
/** A file's current diagnostics. `path` is workspace-relative (forward slashes); an empty list clears it. */
export const FileDiagnostics = z.object({ path: z.string().min(1).max(4096), diagnostics: z.array(Diagnostic).max(1000) }).meta({ id: "FileDiagnostics" });
export type FileDiagnostics = z.infer<typeof FileDiagnostics>;
/** What the IDE sends when diagnostics change: the files that changed, or every file with `replace` (after a reconnect). */
export const PutDiagnosticsRequest = z.object({ files: z.array(FileDiagnostics).max(5000), replace: z.boolean().default(false) }).strict().meta({ id: "PutDiagnosticsRequest" });
export type PutDiagnosticsRequest = z.input<typeof PutDiagnosticsRequest>;
export const DiagnosticsAccepted = z.object({ files: z.number().int(), diagnostics: z.number().int() }).meta({ id: "DiagnosticsAccepted" });

// ── File exclusion (R38): the IDE's check for #File, #Folder, and attachments ─────
/** Paths to check, absolute or workspace-relative. */
export const ExclusionCheckRequest = z.object({ paths: z.array(z.string().min(1).max(4096)).min(1).max(2000) }).strict().meta({ id: "ExclusionCheckRequest" });
export type ExclusionCheckRequest = z.infer<typeof ExclusionCheckRequest>;
/**
 * Each path, in order: `excluded` is why it may never be read or attached ("excluded by
 * .mermaideignore"), or null; `ignored` is whether search and `#Folder` leave it out (excluded, or
 * matched by `.gitignore`). An ignored path that isn't excluded can still be attached by name.
 */
export const ExclusionCheckResult = z
  .object({ results: z.array(z.object({ path: z.string(), excluded: z.string().nullable(), ignored: z.boolean() })) })
  .meta({ id: "ExclusionCheckResult" });
export type ExclusionCheckResult = z.infer<typeof ExclusionCheckResult>;
// ── Hooks (R5): IDE file events for the file triggers ─────────────────────────────

export const FileHookTrigger = z.enum(["PostFileCreate", "PostFileSave", "PostFileDelete"]).meta({ id: "FileHookTrigger" });
export type FileHookTrigger = z.infer<typeof FileHookTrigger>;
/** A file the user created, saved, or deleted in the IDE. `path` is absolute or workspace-relative. */
export const FileHookEvent = z.object({ trigger: FileHookTrigger, path: z.string().min(1).max(4096) }).strict().meta({ id: "FileHookEvent" });
export const PostHookEventsRequest = z.object({ events: z.array(FileHookEvent).min(1).max(500) }).strict().meta({ id: "PostHookEventsRequest" });
export type PostHookEventsRequest = z.infer<typeof PostHookEventsRequest>;
/** How many events were taken and how many hooks they start. The hooks run after the response. */
export const HookEventsAccepted = z.object({ events: z.number().int(), hooks: z.number().int() }).meta({ id: "HookEventsAccepted" });
export type HookEventsAccepted = z.infer<typeof HookEventsAccepted>;

/** The SSE event after a turn's reviewable changes changed (a checkpoint, a hunk decision, a rewind). */
export const REVIEW_EVENT = "mermaide.review";
export const ReviewEvent = z.object({ sessionId: SessionId, turnId: TurnId.nullable() });
export type ReviewEvent = z.infer<typeof ReviewEvent>;

// ── Attention (R2.12) ───────────────────────────────────────────────────────────

/** Unguessable and single use, like an approval id: holding it is the capability to answer it. */
export const AttentionId = z
  .string()
  .regex(/^att_[0-9a-f]{32}$/, "an attention id (att_ followed by 32 hex characters)")
  .brand<"AttentionId">();
export type AttentionId = z.infer<typeof AttentionId>;

/**
 * What needs the user: the agent's `question` tool, a permission ask, a Supervised turn's review,
 * a budget pause (task 13.2), a hook's "ask" decision (task 4.5), a spec task that failed
 * verification `maxAttempts` times or couldn't be verified (task 5.5), or a Bug Fix spec whose
 * reproduction or fix didn't hold up (task 5.6). One card model for all.
 */
export const AttentionKind = z.enum(["question", "permission", "review", "budget", "hook", "task", "bugfix"]);
export type AttentionKind = z.infer<typeof AttentionKind>;

/** `pending` until answered once; `cancelled` when what asked went away (the turn was aborted). */
export const AttentionStatus = z.enum(["pending", "answered", "cancelled"]);
export type AttentionStatus = z.infer<typeof AttentionStatus>;

export const AttentionOptionId = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,39}$/, "an option id, for example allow");
export const AttentionOption = z.object({
  id: AttentionOptionId,
  /** The button text. For fixed kinds the IDE shows its own translated label for the id instead. */
  label: z.string().min(1).max(200),
  description: z.string().max(500).optional(),
});
export type AttentionOption = z.infer<typeof AttentionOption>;

/** The answer: a button, typed text, or both (a question that allows text). */
export const AttentionAnswer = z.object({ optionId: AttentionOptionId.nullable(), text: z.string().max(10_000).nullable() });
export type AttentionAnswer = z.infer<typeof AttentionAnswer>;

/** The fixed option ids of each kind (a question's come from the agent). */
export const PERMISSION_OPTIONS = ["allow", "deny"] as const;
/** A permission card's "Always allow" options: save its rules to the workspace's or the user's permissions.yaml (R10.2). */
export const PERMISSION_REMEMBER_OPTIONS = ["always_workspace", "always_user"] as const;

/** What a permission rule is about (permissions.yaml `kind`). */
export const PermissionRuleKind = z.enum(["read", "write", "shell", "network", "mcp", "external_directory"]);
export type PermissionRuleKind = z.infer<typeof PermissionRuleKind>;
/** A rule "Always allow" would write, shown on the card before it's written. */
export const PermissionRuleSuggestion = z.object({ kind: PermissionRuleKind, pattern: z.string().min(1).max(1000), decision: z.literal("allow") });
export type PermissionRuleSuggestion = z.infer<typeof PermissionRuleSuggestion>;
export const REVIEW_OPTIONS = ["approve", "reject"] as const;
export const BUDGET_OPTIONS = ["raise", "allow_once", "cheaper", "stop"] as const;
export const HOOK_OPTIONS = ["allow", "deny"] as const;
/** A failed spec task's card: run it again (fresh attempts, in the same session), or leave it failed. */
export const TASK_OPTIONS = ["retry", "dismiss"] as const;
/**
 * The verifier's checks (R3.5): project.json's `build`, the task's linked tests, `typecheck`, and
 * `lint`; and a Bug Fix spec's `reproduction` (R3.8), the command bugfix.md records.
 */
export const TaskCheckName = z.enum(["build", "test", "typecheck", "lint", "reproduction", "review"]);
export type TaskCheckName = z.infer<typeof TaskCheckName>;

const attentionFields = {
  id: AttentionId,
  sessionId: SessionId,
  /** The turn that's waiting, when a turn is (a budget pause may come before one starts). */
  turnId: TurnId.nullable(),
  status: AttentionStatus,
  /** One line, in English, for logs, the CLI, and OS notifications. The IDE builds its own text from `detail`. */
  summary: z.string().max(2000),
  options: z.array(AttentionOption).max(12),
  /** Whether a typed answer is accepted. */
  allowText: z.boolean(),
  answer: AttentionAnswer.nullable(),
  createdAt: z.iso.datetime(),
  resolvedAt: z.iso.datetime().nullable(),
};

export const Attention = z
  .discriminatedUnion("kind", [
    z.object({ ...attentionFields, kind: z.literal("question"), detail: z.object({ toolCallId: z.string().nullable(), question: z.string() }) }),
    z.object({
      ...attentionFields,
      kind: z.literal("permission"),
      detail: z.object({
        approvalId: ApprovalId,
        /** The tool call that waits, or null for an ask outside a tool call (the task verifier's commands, task 5.5). */
        toolCallId: z.string().nullable(),
        toolName: z.string(),
        args: z.unknown(),
        /** What an ask outside a tool call is for, in English ("Verify task 1.1 of demo: its test check"). */
        purpose: z.string().max(500).optional(),
        /** Why the policy asks, in English (the IDE shows it as given). */
        reason: z.string().max(2000).optional(),
        /** The rules the "Always allow" options would save. Empty or missing when no rule would settle the ask. */
        rules: z.array(PermissionRuleSuggestion).max(20).optional(),
        /** The PreToolUse hook that asked (`permissionDecision: "ask"`), when a hook asked rather than the policy. Such a card never offers "Always allow". */
        hook: z.string().min(1).max(200).optional(),
      }),
    }),
    z.object({ ...attentionFields, kind: z.literal("review"), detail: z.object({ files: z.array(z.string()) }) }),
    z.object({
      ...attentionFields,
      kind: z.literal("budget"),
      detail: z.object({
        budgetId: z.string().min(1), scope: z.string().min(1), limitUsd: z.number().nonnegative(), spentUsd: z.number().nonnegative(), projectedUsd: z.number().nonnegative().nullable(),
        reservedUsd: z.number().nonnegative().optional(), reservationUsd: z.number().nonnegative().nullable().optional(),
        unresolvedCalls: z.number().int().nonnegative().optional(), reason: z.string().max(2000).nullable().optional(),
        limits: z.array(BudgetStatus).min(1).max(1000).optional(),
      }),
    }),
    z.object({ ...attentionFields, kind: z.literal("hook"), detail: z.object({ hook: z.string().min(1), event: z.string().min(1), toolName: z.string().nullable(), reason: z.string().nullable() }) }),
    z.object({
      ...attentionFields,
      kind: z.literal("task"),
      detail: z.object({
        /** The spec folder's name and root (the same values as `SpecIdSchema` and `SpecRoot`, which are declared later). */
        spec: z.string().regex(/^[a-z0-9][a-z0-9._-]{0,99}$/),
        root: z.enum([".mermaide/specs", ".kiro/specs"]),
        /** The task's id in tasks.md, and its title. */
        task: z.string().regex(/^\d+(?:\.\d+)*[a-z]?$/),
        title: z.string().max(500),
        /** `failed`: verification failed `maxAttempts` times; `blocked`: it couldn't run (project.json, the policy). */
        outcome: z.enum(["failed", "blocked"]),
        attempts: z.number().int().nonnegative(),
        maxAttempts: z.number().int().positive(),
        /** Why, in English: the last failure's summary, cut to fit. */
        reason: z.string().max(2000),
        failedChecks: z.array(TaskCheckName),
      }),
    }),
    z.object({
      ...attentionFields,
      kind: z.literal("bugfix"),
      detail: z.object({
        spec: z.string().regex(/^[a-z0-9][a-z0-9._-]{0,99}$/),
        root: z.enum([".mermaide/specs", ".kiro/specs"]),
        /** `reproduce`: the reproduction never failed on the unfixed code; `fix`: the fix didn't make it pass with the suite still passing. */
        stage: z.enum(["reproduce", "fix"]),
        /** `failed`: `maxAttempts` attempts didn't get there; `blocked`: it couldn't run (project.json, the policy, bugfix.md changed). */
        outcome: z.enum(["failed", "blocked"]),
        attempts: z.number().int().nonnegative(),
        maxAttempts: z.number().int().positive(),
        reason: z.string().max(2000),
        failedChecks: z.array(TaskCheckName),
      }),
    }),
  ])
  .meta({ id: "Attention" });
export type Attention = z.infer<typeof Attention>;
export type AttentionDetail<K extends AttentionKind> = Extract<Attention, { kind: K }>["detail"];

/** The SSE event for a card that was raised, answered, or cancelled. Its data is `{ attention }`. */
export const ATTENTION_EVENT = "mermaide.attention";
export const AttentionEvent = z.object({ attention: Attention });
export type AttentionEvent = z.infer<typeof AttentionEvent>;

export const AttentionParams = z.object({ id: AttentionId });
export const AttentionQuery = z
  .object({
    status: z.enum(["pending", "all"]).default("pending"),
    session: SessionId.optional(),
    limit: z.coerce.number().int().min(1).max(500).default(200),
  })
  .strict()
  .meta({ id: "AttentionQuery" });
export const AttentionList = z.object({ attention: z.array(Attention) }).meta({ id: "AttentionList" });
export type AttentionList = z.infer<typeof AttentionList>;

/**
 * Answer a card, from any surface. Answering again with the same answer returns the card
 * (idempotent); a different answer after the first one is a 409.
 */
export const AnswerAttentionRequest = z
  .object({ optionId: AttentionOptionId.optional(), text: z.string().trim().min(1).max(10_000).optional() })
  .strict()
  .refine((body) => body.optionId !== undefined || body.text !== undefined, "an optionId or a text answer")
  .meta({ id: "AnswerAttentionRequest" });
export type AnswerAttentionRequest = z.input<typeof AnswerAttentionRequest>;

/** Provider metadata kept to send a reasoning block back, keyed by provider (`anthropic`, `bedrock`). */
export const ProviderReplay = z.record(z.string(), z.record(z.string(), z.json()));
export type ProviderReplay = z.infer<typeof ProviderReplay>;

/** One part of a conversation message. `callId` is the provider's tool-call id, which is what the model sees. */
export const ContentPart = z.discriminatedUnion("type", [
  /** `steerId` marks text the user sent to steer a running turn (R2.9). */
  z.object({ type: z.literal("text"), text: z.string(), steerId: SteerId.optional() }),
  /**
   * The model's thinking, as the provider returned it, shown to the user. `replay` is the
   * provider's opaque data for sending it back (Anthropic's signature, Bedrock's): Claude with
   * thinking on requires the signed block before the tool calls it made. Without `replay` it's
   * never sent back.
   */
  z.object({ type: z.literal("reasoning"), text: z.string(), replay: ProviderReplay.optional() }),
  ReferencePart,
  ImagePart,
  z.object({ type: z.literal("tool-call"), callId: z.string().min(1), name: z.string().min(1), args: z.unknown() }),
  z.object({ type: z.literal("tool-result"), callId: z.string().min(1), output: z.string(), isError: z.boolean() }),
]);
export type ContentPart = z.infer<typeof ContentPart>;

export const HistoryMessage = z
  .object({
    role: z.enum(["user", "assistant"]),
    content: z.array(ContentPart),
  })
  .meta({ id: "HistoryMessage" });
export type HistoryMessage = z.infer<typeof HistoryMessage>;

/**
 * A stored message as clients read it (`GET /v1/sessions/:id/messages`). Images come without
 * their data, and each reference without its text, so the chat can rebuild a session cheaply.
 */
export const StoredPart = z.discriminatedUnion("type", [
  z.object({ type: z.literal("text"), text: z.string(), steerId: SteerId.optional() }),
  z.object({ type: z.literal("reasoning"), text: z.string() }),
  z.object({ type: z.literal("reference"), kind: ReferenceKind, label: z.string(), source: z.string(), truncated: z.boolean().optional() }),
  z.object({ type: z.literal("image"), name: z.string(), mediaType: ImageMediaType, bytes: z.number().int().nonnegative() }),
  z.object({ type: z.literal("tool-call"), callId: z.string(), name: z.string() }),
  z.object({ type: z.literal("tool-result"), callId: z.string(), isError: z.boolean() }),
]);
export type StoredPart = z.infer<typeof StoredPart>;

export const StoredMessage = z
  .object({
    turnId: TurnId,
    /** Position in the session's history. */
    ordinal: z.number().int().positive(),
    role: z.enum(["user", "assistant"]),
    parts: z.array(StoredPart),
    createdAt: z.iso.datetime(),
  })
  .meta({ id: "StoredMessage" });
export type StoredMessage = z.infer<typeof StoredMessage>;
export const MessageList = z.object({ messages: z.array(StoredMessage) }).meta({ id: "MessageList" });
export type MessageList = z.infer<typeof MessageList>;

/** `GET /mermaide/v1/sessions/search?q=…`: session titles and message text (R2.11). */
export const SessionSearchQuery = z
  .object({
    q: z.string().trim().min(1).max(200),
    limit: z.coerce.number().int().min(1).max(100).default(20),
  })
  .strict()
  .meta({ id: "SessionSearchQuery" });
export const SessionSearchHit = z
  .object({
    session: Session,
    match: z.discriminatedUnion("in", [
      z.object({ in: z.literal("title") }),
      z.object({
        in: z.literal("message"),
        turnId: TurnId,
        role: z.enum(["user", "assistant"]),
        /** A short excerpt around the match. */
        snippet: z.string(),
        /** The matched words in `snippet`, as [start, length] in UTF-16 code units. */
        ranges: z.array(z.tuple([z.number().int().nonnegative(), z.number().int().positive()])),
      }),
    ]),
  })
  .meta({ id: "SessionSearchHit" });
export type SessionSearchHit = z.infer<typeof SessionSearchHit>;
export const SessionSearchResult = z.object({ results: z.array(SessionSearchHit) }).meta({ id: "SessionSearchResult" });
export type SessionSearchResult = z.infer<typeof SessionSearchResult>;

/** `GET /v1/sessions/:id/export?format=…` (R2.11). Image data is left out; each image is listed by name. */
export const SessionExportQuery = z.object({ format: z.enum(["markdown", "json"]).default("markdown") }).strict().meta({ id: "SessionExportQuery" });
export const SessionExport = z
  .object({ filename: z.string(), mediaType: z.enum(["text/markdown", "application/json"]), content: z.string() })
  .meta({ id: "SessionExport" });
export type SessionExport = z.infer<typeof SessionExport>;

/** A spec folder the Core can read for `#Spec` (R2.6): `.mermaide/specs/<id>` or `.kiro/specs/<id>`. */
export const SpecIdSchema = z.string().regex(/^[a-z0-9][a-z0-9._-]{0,99}$/, "a spec folder name");
export const SpecRoot = z.enum([".mermaide/specs", ".kiro/specs"]);
export const SpecSummary = z
  .object({ id: SpecIdSchema, root: SpecRoot, files: z.array(z.enum(["requirements.md", "bugfix.md", "plan.md", "design.md", "tasks.md"])) })
  .meta({ id: "SpecSummary" });
export type SpecSummary = z.infer<typeof SpecSummary>;
export const SpecList = z.object({ specs: z.array(SpecSummary) }).meta({ id: "SpecList" });
export type SpecList = z.infer<typeof SpecList>;
export const SpecParams = z.object({ id: SpecIdSchema });
export const SpecContentQuery = z.object({ root: SpecRoot.optional() }).strict().meta({ id: "SpecContentQuery" });
export const SpecContent = z
  .object({
    id: SpecIdSchema,
    root: SpecRoot,
    /** The spec's documents, in the order requirements (or bugfix), design, tasks. */
    files: z.array(z.object({ name: z.string(), text: z.string() })),
    truncated: z.boolean(),
  })
  .meta({ id: "SpecContent" });
export type SpecContent = z.infer<typeof SpecContent>;

// ── The spec engine (task 5.3, R3.1–R3.3, R3.7) ────────────────────────────────

/** Kiro's two feature workflows, Quick Spec, Bug Fix, and Plan (spec.json `workflow`). */
export const SpecWorkflowName = z.enum(["requirements-first", "design-first", "quick", "bugfix", "plan"]);
/** A spec document's phase: `requirements.md`, `bugfix.md`, `plan.md`, `design.md`, `tasks.md`. */
export const SpecDocumentName = z.enum(["requirements", "bugfix", "plan", "design", "tasks"]);
export const SpecPhaseName = z.enum(["requirements", "bugfix", "plan", "design", "tasks", "executing", "done", "stale"]);
export const SpecSha256 = z.string().regex(/^[0-9a-f]{64}$/, "a SHA-256 in lower-case hex");
export const SpecApproval = z.object({ sha256: SpecSha256, at: z.iso.datetime() });
/**
 * Where one document of the workflow is: `pending` (a later phase), `draft` (its phase, nothing
 * to review yet), `drafting` (its phase session's turn is running), `review` (written, waiting for
 * approval or changes), `approved`, or `stale` (changed since its approval).
 */
export const SpecPhaseStatus = z.enum(["pending", "draft", "drafting", "review", "approved", "stale"]);
export const SpecPhaseView = z.object({
  document: SpecDocumentName,
  /** Workspace-relative, with `/`. */
  file: z.string(),
  /** The workflow agent that writes it. */
  agent: AgentName,
  status: SpecPhaseStatus,
  /** The SHA-256 of the file now, or null when it doesn't exist. */
  sha256: SpecSha256.nullable(),
  approval: SpecApproval.nullable(),
  /** The phase session, and its running turn while drafting. */
  sessionId: SessionId.nullable(),
  turnId: TurnId.nullable(),
  /** Why the last draft didn't reach review (the turn failed, or wrote no document). */
  error: z.string().nullable(),
});
export type SpecPhaseView = z.infer<typeof SpecPhaseView>;
export const SpecImpactSource = z.enum(["reference", "model"]);
/** What an edit to an approved document affects (R3.7): found by requirement id, then refined by the `cheap` role. */
export const SpecAnalysis = z.object({
  /** `reference_only`: no model could run it (see `reason`); `failed`: the model's reply was unusable. Both keep the reference items. */
  status: z.enum(["running", "done", "reference_only", "failed"]),
  reason: z.string().nullable(),
  summary: z.string().nullable(),
  changedRequirements: z.array(z.object({ id: z.string(), kind: z.enum(["added", "removed", "changed"]), before: z.string().nullable(), after: z.string().nullable() })),
  designSections: z.array(z.object({ heading: z.string(), path: z.string(), line: z.number().int().nonnegative(), requirements: z.array(z.string()), sources: z.array(SpecImpactSource), reason: z.string().nullable() })),
  tasks: z.array(z.object({ id: z.string().nullable(), title: z.string(), line: z.number().int().nonnegative(), requirements: z.array(z.string()), sources: z.array(SpecImpactSource), reason: z.string().nullable() })),
});
export type SpecAnalysis = z.infer<typeof SpecAnalysis>;
/** `interrupted` includes a run the Core lost track of (it restarted while the turn ran). */
export const SpecExecution = z
  .object({
    sessionId: SessionId,
    turnId: TurnId,
    sha256: SpecSha256,
    at: z.iso.datetime(),
    status: z.enum(["running", "completed", "failed", "interrupted"]),
    reason: z.string().nullable(),
  })
  .meta({ id: "SpecExecution" });
export type SpecExecution = z.infer<typeof SpecExecution>;
export const SpecStatus = z
  .object({
    id: SpecIdSchema,
    root: SpecRoot,
    /** Workspace-relative, with `/`. */
    folder: z.string(),
    workflow: SpecWorkflowName,
    phase: SpecPhaseName,
    /** `file`: from spec.json. `inferred`: no spec.json yet (a Kiro spec read in place); one is written when the user starts a phase or approves. */
    state: z.enum(["file", "inferred"]),
    /** A spec.json from a newer Mermaide: shown, never changed. */
    readOnly: z.boolean(),
    phases: z.array(SpecPhaseView),
    stale: z.object({ documents: z.array(SpecDocumentName), from: SpecPhaseName, analysis: SpecAnalysis }).nullable(),
    tasks: z.object({ total: z.number().int().nonnegative(), completed: z.number().int().nonnegative(), required: z.number().int().nonnegative(), requiredCompleted: z.number().int().nonnegative() }).nullable(),
    /** A Plan spec's last "Approve and execute" (R3.8): the build turn and the approved plan.md's SHA-256 it carried. null for other workflows and before one. */
    execution: SpecExecution.nullable(),
  })
  .meta({ id: "SpecStatus" });
export type SpecStatus = z.infer<typeof SpecStatus>;
export const CreateSpecRequest = z
  .object({
    name: SpecIdSchema,
    workflow: SpecWorkflowName,
    /** What to build or fix. With it, the first phase starts at once. */
    prompt: z.string().trim().min(1).max(100_000).optional(),
    model: ModelRef.nullable().optional(),
    effort: ReasoningEffort.nullable().optional(),
  })
  .strict()
  .meta({ id: "CreateSpecRequest" });
export type CreateSpecRequest = z.input<typeof CreateSpecRequest>;
export const SpecPhaseParams = z.object({ id: SpecIdSchema, phase: SpecDocumentName });
export const StartSpecPhaseRequest = z
  .object({
    /** Continue only into a missing draft after this preceding approval. Never regenerate stale work. */
    afterApproval: SpecSha256.optional(),
    prompt: z.string().trim().min(1).max(100_000).optional(),
    model: ModelRef.nullable().optional(),
    effort: ReasoningEffort.nullable().optional(),
  })
  .strict()
  .meta({ id: "StartSpecPhaseRequest" });
export type StartSpecPhaseRequest = z.input<typeof StartSpecPhaseRequest>;
/** `sha256`: the text the user reviewed; a document that changed since is refused (409). */
export const ApproveSpecPhaseRequest = z.object({ sha256: SpecSha256.optional() }).strict().meta({ id: "ApproveSpecPhaseRequest" });
export type ApproveSpecPhaseRequest = z.input<typeof ApproveSpecPhaseRequest>;
/**
 * "Approve and execute" a plan (R3.8). `sha256`: the plan.md the user reviewed; a plan that
 * changed since is refused (409). `model` and `mode` are the build session's (default: autopilot).
 */
export const ExecuteSpecPlanRequest = z.object({ sha256: SpecSha256.optional(), model: ModelRef.nullable().optional(), mode: SessionMode.optional() }).strict().meta({ id: "ExecuteSpecPlanRequest" });
export type ExecuteSpecPlanRequest = z.input<typeof ExecuteSpecPlanRequest>;
export const RequestSpecChangesRequest = z.object({ feedback: z.string().trim().min(1).max(100_000) }).strict().meta({ id: "RequestSpecChangesRequest" });
export type RequestSpecChangesRequest = z.input<typeof RequestSpecChangesRequest>;
/** A spec action's result: the spec now, and the phase session and turn it started, if any. */
export const SpecActionResult = z.object({ spec: SpecStatus, session: Session.nullable(), turn: Turn.nullable() }).meta({ id: "SpecActionResult" });
export type SpecActionResult = z.infer<typeof SpecActionResult>;
/** The SSE event after a spec's phase or a phase's status changed. Its data is `SpecEvent`; refetch the status. */
export const SPEC_EVENT = "mermaide.spec";
export const SpecEvent = z.object({
  id: SpecIdSchema,
  root: SpecRoot,
  phase: SpecPhaseName,
  document: SpecDocumentName.nullable(),
  /** `execution_failed`: a plan's build turn ended without completing (the spec stays executing). */
  reason: z.enum(["created", "started", "drafted", "draft_failed", "approved", "changes_requested", "stale", "fresh", "analyzed", "done", "executing", "execution_failed"]),
});
export type SpecEvent = z.infer<typeof SpecEvent>;

/**
 * What a tool does to the world. This decides the resume rule after a crash:
 * read-only and idempotent calls are re-run, side-effect calls never are.
 */
export const ToolEffect = z.enum(["read-only", "idempotent", "side-effect"]);
export type ToolEffect = z.infer<typeof ToolEffect>;

/**
 * `running` is written before the tool starts, so after a crash `pending` means "never started"
 * and `running` means "may have run".
 */
export const ToolCallStatus = z.enum([
  "pending",
  "awaiting_approval",
  /** The `question` tool, waiting for the user's answer (R2.12). */
  "awaiting_answer",
  "approved",
  "denied",
  "running",
  "completed",
  "failed",
  "aborted",
  "interrupted",
]);
export type ToolCallStatus = z.infer<typeof ToolCallStatus>;

/** Version of the event envelope. Bumped only for incompatible envelope changes. */
export const EVENT_SCHEMA_VERSION = 1;

/** One event on the SSE stream. `seq` increases by one for every event the Core emits. */
export const EventEnvelope = z
  .object({
    seq: z.number().int().nonnegative(),
    schemaVersion: z.literal(EVENT_SCHEMA_VERSION),
    type: z.string().min(1),
    at: z.iso.datetime(),
    data: z.unknown(),
  })
  .meta({ id: "EventEnvelope" });
export type EventEnvelope = z.infer<typeof EventEnvelope>;

/** How `GET /mermaide/v1/usage` groups calls (R15.5). `day` is the Core's local calendar day. */
export const UsageGroup = z.enum(["turn", "session", "spec", "task", "model", "role", "day"]);
export type UsageGroup = z.infer<typeof UsageGroup>;

/**
 * Query string of `GET /mermaide/v1/usage`. `from` is inclusive and `to` exclusive. `scope`
 * `workspace` keeps only this Core's workspace; the default `all` covers every workspace,
 * because telemetry.db is shared by every Core of the user.
 */
export const UsageQuery = z
  .object({
    group: UsageGroup,
    from: z.iso.datetime().optional(),
    to: z.iso.datetime().optional(),
    session: SessionId.optional(),
    /** Only one spec's or one spec task's calls, for its cost receipt (R15.4). */
    spec: z.string().min(1).max(200).optional(),
    task: z.string().min(1).max(200).optional(),
    scope: z.enum(["all", "workspace"]).default("all"),
    limit: z.coerce.number().int().min(1).max(10_000).default(1000),
  })
  .strict()
  .meta({ id: "UsageQuery" });
export type UsageQuery = z.output<typeof UsageQuery>;

const tokenSum = z.number().int().nonnegative();
const usd = z.number().nonnegative();
/** One group's totals. Cache reads and writes are separate line items everywhere (R15.3). */
export const UsageRow = z
  .object({
    key: z.string(),
    calls: z.number().int().positive(),
    /**
     * Calls whose usage or cost is incomplete. When it's above 0 the totals aren't exact and the
     * UI says "incomplete", never shows them as final (R15.1).
     */
    incompleteCalls: z.number().int().nonnegative(),
    /** Calls with no price at all; they add nothing to `costUsd`. */
    unpricedCalls: z.number().int().nonnegative(),
    tokens: z.object({ input: tokenSum, cacheRead: tokenSum, cacheWrite5m: tokenSum, cacheWrite1h: tokenSum, output: tokenSum, reasoning: tokenSum }),
    costUsd: z.object({ input: usd, cacheRead: usd, cacheWrite5m: usd, cacheWrite1h: usd, output: usd, reasoning: usd, total: usd }),
    /** What the provider itself said calls cost (OpenRouter), next to our cost for the same calls. */
    providerCost: z.object({ calls: z.number().int().nonnegative(), providerUsd: usd, oursUsd: usd }),
    /** Cache reads over all input tokens of the calls that report cache reads; null without any. */
    cacheHitRate: z.number().min(0).max(1).nullable(),
    firstAt: z.iso.datetime(),
    lastAt: z.iso.datetime(),
  })
  .meta({ id: "UsageRow" });
export type UsageRow = z.infer<typeof UsageRow>;

/** `truncated` is true when more groups matched than `limit`; summing `rows` then undercounts. */
export const UsageReport = z.object({ group: UsageGroup, rows: z.array(UsageRow), truncated: z.boolean() }).meta({ id: "UsageReport" });
export type UsageReport = z.infer<typeof UsageReport>;

/** `GET /mermaide/v1/usage/cache?session=…` (R15.6): one session's prompt-cache health. */
export const CacheHealthQuery = z.object({ session: SessionId }).strict().meta({ id: "CacheHealthQuery" });
export const CacheHealthReport = z
  .object({
    session: z.string(),
    /** Calls the rate covers: the session's last 20 at most. */
    calls: z.number().int().nonnegative(),
    rate: z.number().min(0).max(1).nullable(),
    /** True when the rate is under 50%. */
    warning: z.boolean(),
    /** The likely reason for misses: idle gaps past the cache lifetime, model switches, a changing prompt prefix, or no cache data. */
    cause: z.enum(["ttl_expiry", "model_switch", "prefix_churn", "not_reported"]).nullable(),
    idleMisses: z.number().int().nonnegative(),
    switchMisses: z.number().int().nonnegative(),
  })
  .meta({ id: "CacheHealthReport" });
export type CacheHealthReport = z.infer<typeof CacheHealthReport>;

/** `GET /mermaide/v1/usage/export` (R15.8): the calls in a range as CSV. */
export const UsageExportQuery = z
  .object({
    from: z.iso.datetime().optional(),
    to: z.iso.datetime().optional(),
    session: SessionId.optional(),
    scope: z.enum(["all", "workspace"]).default("all"),
    limit: z.coerce.number().int().min(1).max(100_000).default(100_000),
  })
  .strict()
  .meta({ id: "UsageExportQuery" });
export const UsageExport = z
  .object({ filename: z.string(), csv: z.string(), rows: z.number().int().nonnegative(), truncated: z.boolean() })
  .meta({ id: "UsageExport" });
export type UsageExport = z.infer<typeof UsageExport>;

const providerId = z.string().regex(/^[a-z0-9][a-z0-9._-]{0,63}$/, "a provider id, for example anthropic");
const catalogModelId = z.string().regex(/^[a-z0-9][a-z0-9._-]*\/[A-Za-z0-9][A-Za-z0-9._:/-]*$/, "provider/model");
const roleName = z.string().regex(/^[a-z][a-z0-9-]*$/, "a role name, for example backend");
/** A role's model chain, tried in order. */
export const RoleChains = z.record(roleName, z.array(catalogModelId).min(1).max(20));
export type RoleChains = z.infer<typeof RoleChains>;

export const ProviderParams = z.object({ id: providerId });

export const ProviderEntry = z
  .object({
    id: z.string(),
    name: z.string(),
    sdk: z.string(),
    local: z.boolean(),
    docs: z.string().nullable(),
    /** Where Settings stores this provider's key in the OS keychain. */
    secretName: z.string(),
    env: z.array(z.string()),
    /** Where its credential comes from now; `missing` means its models are skipped. */
    credential: z.enum(["keychain", "env", "not_needed", "missing"]),
    models: z.number().int().nonnegative(),
  })
  .meta({ id: "ProviderEntry" });
export type ProviderEntry = z.infer<typeof ProviderEntry>;
export const ProviderList = z.object({ providers: z.array(ProviderEntry) }).meta({ id: "ProviderList" });
export type ProviderList = z.infer<typeof ProviderList>;

/** A key check: list the provider's models with the stored key. It costs nothing. */
export const ProviderCheck = z
  .discriminatedUnion("status", [
    z.object({
      status: z.literal("ok"),
      models: z.number().int().nonnegative(),
      sample: z.array(z.string()),
      /** Catalog models the provider listed, excluding deprecated and explicitly tool-incompatible models. */
      catalogMatches: z.array(ModelRef).max(100).optional(),
    }),
    z.object({ status: z.literal("failed"), reason: z.enum(["no_key", "unauthorized", "unreachable", "bad_response", "unsupported"]), message: z.string() }),
  ])
  .meta({ id: "ProviderCheck" });
export type ProviderCheck = z.infer<typeof ProviderCheck>;

export const PresetSummary = z.object({ id: z.string(), label: z.string(), summary: z.string(), roles: RoleChains }).meta({ id: "PresetSummary" });
export type PresetSummary = z.infer<typeof PresetSummary>;
export const PresetList = z.object({ presets: z.array(PresetSummary) }).meta({ id: "PresetList" });
export type PresetList = z.infer<typeof PresetList>;

/**
 * The user's roles (`roles:` in ~/.mermaide/models.yaml). `resolved` is the model each role
 * would use now: the first in its chain with a usable credential, or null.
 */
export const RoleConfig = z
  .object({ roles: RoleChains, resolved: z.record(z.string(), z.string().nullable()), effective: RoleChains.optional(), sources: z.record(z.string(), z.enum(["user", "workspace"])).optional() })
  .meta({ id: "RoleConfig" });
export type RoleConfig = z.infer<typeof RoleConfig>;

/** Replace the user's roles with a preset's, or with explicit chains. */
export const PutRolesRequest = z
  .union([z.object({ preset: z.string().regex(/^[a-z][a-z0-9-]*$/) }).strict(), z.object({ roles: RoleChains }).strict()])
  .meta({ id: "PutRolesRequest" });
export type PutRolesRequest = z.infer<typeof PutRolesRequest>;

/** Config (R32, task 4.1): where config lives, what was loaded from where, and what won. */
export const ConfigScope = z.enum(["workspace", "user"]).meta({ id: "ConfigScope" });
export type ConfigScope = z.infer<typeof ConfigScope>;
export const ConfigKind = z.enum(["steering", "spec", "hook", "agent", "skill", "pearl", "mcp", "permission", "command", "instructions", "routing", "research"]).meta({ id: "ConfigKind" });
export type ConfigKind = z.infer<typeof ConfigKind>;
/** `mermaide`, or the connector's id (`kiro`, `claude`, …). */
const configOrigin = z.string().min(1);
/** Where an item came from: the file (a spec's folder), and the line when it's one entry of a file. */
export const ConfigSource = z.object({ connector: configOrigin, path: z.string(), line: z.number().int().positive().optional() }).meta({ id: "ConfigSource" });
export type ConfigSource = z.infer<typeof ConfigSource>;
export const ConfigItem = z
  .object({
    kind: ConfigKind,
    /** `<kind>:<name>`, for example `steering:tech` or `mcp:github`. */
    id: z.string(),
    scope: ConfigScope,
    source: ConfigSource,
    /** The normalized Mermaide shape for the kind (front-matter for Markdown kinds; MCP `env` and `headers` values are masked). */
    data: z.unknown(),
    /** `<connector>:<path>` of the item that won over this one (R32.4). */
    overriddenBy: z.string().optional(),
  })
  .meta({ id: "ConfigItem" });
export type ConfigItem = z.infer<typeof ConfigItem>;
/** A file that didn't parse or match its schema: the file, a JSON pointer into it (`""` for the whole file), and the line when known. */
export const ConfigProblem = z
  .object({ file: z.string(), path: z.string(), message: z.string(), line: z.number().int().positive().optional(), scope: ConfigScope, connector: configOrigin })
  .meta({ id: "ConfigProblem" });
export type ConfigProblem = z.infer<typeof ConfigProblem>;
/** Something a connector found but can't map to Mermaide config (R32.6). */
export const UnmappedConfigItem = z.object({ connector: z.string(), path: z.string(), reason: z.string() }).meta({ id: "UnmappedConfigItem" });
export type UnmappedConfigItem = z.infer<typeof UnmappedConfigItem>;
export const ConnectorMode = z.enum(["off", "read", "import", "sync"]).meta({ id: "ConnectorMode", description: "off, read in place, import once, or two-way sync (R32.3)." });
export type ConnectorMode = z.infer<typeof ConnectorMode>;
export const ConnectorState = z
  .object({
    id: z.string(),
    scope: ConfigScope,
    root: z.string(),
    detected: z.boolean(),
    /** The mode set in connectors.yaml, or the default (read when detected). */
    mode: ConnectorMode,
    /** What happens in this scope: two-way sync covers the workspace folder only, and import runs once. */
    active: ConnectorMode,
    loaded: z.boolean(),
  })
  .meta({ id: "ConnectorState" });
export type ConnectorState = z.infer<typeof ConnectorState>;
export const ConnectorParams = z.object({ id: z.string().regex(/^[a-z][a-z0-9-]{0,31}$/) }).meta({ id: "ConnectorParams" });
export type ConnectorParams = z.infer<typeof ConnectorParams>;
export const ConnectorSummary = z
  .object({
    id: z.string(),
    /** The modes this connector supports. */
    modes: z.array(ConnectorMode),
    /** The mode set for the workspace (connectors.yaml), or the default. */
    mode: ConnectorMode,
    scopes: z.array(
      ConnectorState.extend({
        /** Items it loaded here, and how many of them another item overrides. */
        items: z.number().int().nonnegative(),
        overridden: z.number().int().nonnegative(),
        problems: z.number().int().nonnegative(),
        unmapped: z.array(UnmappedConfigItem),
      }),
    ),
    conflicts: z.number().int().nonnegative(),
  })
  .meta({ id: "ConnectorSummary" });
export type ConnectorSummary = z.infer<typeof ConnectorSummary>;
export const ConnectorList = z.object({ priority: z.array(z.string()), connectors: z.array(ConnectorSummary), conflicts: z.number().int().nonnegative() }).meta({ id: "ConnectorList" });
export type ConnectorList = z.infer<typeof ConnectorList>;
export const PutConnectorModeRequest = z.object({ mode: ConnectorMode }).strict().meta({ id: "PutConnectorModeRequest" });
export type PutConnectorModeRequest = z.infer<typeof PutConnectorModeRequest>;
const ImportedFile = z.object({ scope: ConfigScope, from: z.string(), to: z.string() });
export const ConnectorImport = z
  .object({ connector: z.string(), copied: z.array(ImportedFile), unchanged: z.array(ImportedFile), skipped: z.array(ImportedFile.extend({ reason: z.string() })) })
  .meta({ id: "ConnectorImport" });
export type ConnectorImport = z.infer<typeof ConnectorImport>;
export const ConnectorModeResult = z.object({ connectors: ConnectorList, imported: ConnectorImport.nullable() }).meta({ id: "ConnectorModeResult" });
export type ConnectorModeResult = z.infer<typeof ConnectorModeResult>;
const lines = z.array(z.string());
export const Diff3Chunk = z
  .discriminatedUnion("kind", [
    z.object({ kind: z.literal("same"), lines }),
    z.object({ kind: z.enum(["ours", "theirs", "both"]), base: lines, lines }),
    z.object({ kind: z.literal("conflict"), base: lines, ours: lines, theirs: lines }),
  ])
  .meta({ id: "Diff3Chunk" });
export type Diff3Chunk = z.infer<typeof Diff3Chunk>;
export const SyncConflictView = z
  .object({
    id: z.string(),
    connector: z.string(),
    mermaidePath: z.string(),
    toolPath: z.string(),
    /** The content at the last sync, null when unknown; ours is `.mermaide/`, theirs the tool's folder (null when deleted). */
    base: z.string().nullable(),
    ours: z.string().nullable(),
    theirs: z.string().nullable(),
    diff: z.object({ baseKnown: z.boolean(), chunks: z.array(Diff3Chunk), conflicts: z.number().int().nonnegative(), merged: z.string().optional() }),
  })
  .meta({ id: "SyncConflictView" });
export type SyncConflictView = z.infer<typeof SyncConflictView>;
export const SyncConflictList = z.object({ conflicts: z.array(SyncConflictView) }).meta({ id: "SyncConflictList" });
export type SyncConflictList = z.infer<typeof SyncConflictList>;
export const ResolveConflictRequest = z
  .discriminatedUnion("take", [z.object({ id: z.string().min(1).max(4096), take: z.enum(["mermaide", "tool"]) }).strict(), z.object({ id: z.string().min(1).max(4096), take: z.literal("merged"), content: z.string().max(1024 * 1024) }).strict()])
  .meta({ id: "ResolveConflictRequest" });
export type ResolveConflictRequest = z.infer<typeof ResolveConflictRequest>;
export const EffectiveConfig = z
  .object({
    compiledAt: z.string(),
    roots: z.array(z.object({ scope: ConfigScope, path: z.string(), present: z.boolean() })),
    /** Connector priority inside a scope, highest first (connectors.yaml). */
    priority: z.array(z.string()),
    connectors: z.array(ConnectorState),
    /** Every item, grouped by key: the winner first, then the items it overrides. */
    items: z.array(ConfigItem),
    /** MCP servers merged per server name. */
    mcpServers: z.array(z.object({ name: z.string(), scope: ConfigScope, source: ConfigSource, config: z.unknown(), overridden: z.array(ConfigSource) })),
    /** Permission files as policy layers, lowest precedence first; a deny from any of them is kept. */
    permissions: z.array(z.object({ scope: ConfigScope, connector: configOrigin, file: z.string(), broken: z.string().nullable() })),
    /** Every `.mermaide` config file found, and whether it matched its schema. */
    files: z.array(z.object({ path: z.string(), schema: z.string(), valid: z.boolean() })),
    problems: z.array(ConfigProblem),
  })
  .meta({ id: "EffectiveConfig" });
export type EffectiveConfig = z.infer<typeof EffectiveConfig>;
export const UnmappedConfig = z.object({ unmapped: z.array(UnmappedConfigItem) }).meta({ id: "UnmappedConfig" });
export type UnmappedConfig = z.infer<typeof UnmappedConfig>;

// ── Hooks UI (R5.5, R5.7, R5.8, task 4.6): list, change, draft, and run hooks ─────────────────

export const HookTriggerName = z
  .enum(["PreToolUse", "PostToolUse", "SessionStart", "Stop", "UserPromptSubmit", "PreTaskExec", "PostTaskExec", "PostFileCreate", "PostFileSave", "PostFileDelete", "PreCompact", "PreCommit", "PostCommit"])
  .meta({ id: "HookTriggerName" });
export type HookTriggerName = z.infer<typeof HookTriggerName>;
export const HookActionView = z
  .discriminatedUnion("type", [z.object({ type: z.literal("command"), command: z.string(), timeout: z.number().int().optional() }), z.object({ type: z.literal("agent"), prompt: z.string() })])
  .meta({ id: "HookActionView" });
export type HookActionView = z.infer<typeof HookActionView>;
/** A hook entry as written in a v1 hook file. The Core checks it against schemas/v1/hooks before writing. */
export const HookEntry = z
  .object({ name: z.string(), description: z.string().optional(), trigger: HookTriggerName, matcher: z.string().optional(), enabled: z.boolean().optional(), action: HookActionView })
  .meta({ id: "HookEntry" });
export type HookEntry = z.infer<typeof HookEntry>;
/** How a hook's last run since the Core started ended (kept in memory). */
export const HookLastRun = z
  .object({ at: z.string(), result: z.enum(["passed", "blocked", "failed", "timeout", "agent"]), code: z.number().int().nullable(), ms: z.number().int().nonnegative(), trigger: HookTriggerName })
  .meta({ id: "HookLastRun" });
export type HookLastRun = z.infer<typeof HookLastRun>;
export const HookView = z
  .object({
    /** Stable while the file and the entry's name stay: `hook:<file>/<name>`. */
    id: z.string(),
    name: z.string(),
    description: z.string().nullable(),
    trigger: HookTriggerName,
    matcher: z.string().nullable(),
    action: HookActionView,
    enabled: z.boolean(),
    scope: ConfigScope,
    /** `mermaide`, or the connector it came through. */
    origin: z.string(),
    file: z.string(),
    index: z.number().int().nonnegative(),
    /** Why it can't be changed here (a connector's file read in place), or null. */
    readOnly: z.string().nullable(),
    lastRun: HookLastRun.nullable(),
  })
  .meta({ id: "HookView" });
export type HookView = z.infer<typeof HookView>;
export const HookStarter = z
  .object({
    id: z.enum(["post-edit-checks", "stop-tests", "pre-write-secrets"]),
    name: z.string(),
    description: z.string(),
    /** The entry to add, or null when the project has no command for it. */
    hook: HookEntry.nullable(),
    unavailable: z.string().nullable(),
    /** Scopes whose quality-gates.json already has it. */
    installed: z.array(ConfigScope),
  })
  .meta({ id: "HookStarter" });
export type HookStarter = z.infer<typeof HookStarter>;
export const ProjectCommandsView = z
  .object({
    source: z.enum(["project.json", "detected", "none"]),
    files: z.array(z.string()),
    commands: z.object({ build: z.string().optional(), test: z.string().optional(), typecheck: z.string().optional(), lint: z.string().optional(), testRelated: z.string().optional() }),
    problem: z.string().nullable(),
  })
  .meta({ id: "ProjectCommandsView" });
export type ProjectCommandsView = z.infer<typeof ProjectCommandsView>;

// ── Project commands (task 5.4, R3.5; design: "Project commands (`.mermaide/project.json`)") ──

/**
 * `.mermaide/project.json`, version 1. The Core checks a saved file against
 * schemas/v1/project.schema.json (the design's schema); this mirrors it for the routes' types,
 * and `project/test/schema.test.ts` keeps the two in step.
 */
export const ProjectFileData = z
  .object({
    version: z.literal(1).optional(),
    build: z.string().min(1).optional(),
    test: z.string().min(1).optional(),
    typecheck: z.string().min(1).optional(),
    lint: z.string().min(1).optional(),
    format: z.string().min(1).optional(),
    propertyTests: z.enum(["fast-check", "hypothesis", "proptest", "jqwik"]).optional(),
    testFilter: z.string().regex(/\{pattern\}/).optional(),
    dev: z.object({ command: z.string().min(1), port: z.number().int().min(1).max(65535).optional(), ready: z.string().optional() }).strict().optional(),
    ports: z.record(z.string(), z.number().int().min(1).max(65535)).optional(),
  })
  .strict()
  .meta({ id: "ProjectFileData" });
export type ProjectFileData = z.infer<typeof ProjectFileData>;
/** Where a detected value came from: a workspace-relative file and the key, script, or target in it (1-based line for line-oriented files). */
export const ProjectEvidence = z.object({ file: z.string(), key: z.string(), line: z.number().int().positive().optional() });
export const ProjectEcosystem = z.enum(["node", "rust", "python", "go", "gradle", "make"]);
/** One value a detector found. `testRelated` isn't a project.json field (the starter gates use it). */
export const ProjectCandidate = z.object({
  field: z.enum(["build", "test", "testFilter", "typecheck", "lint", "format", "dev", "propertyTests", "testRelated"]),
  ecosystem: ProjectEcosystem,
  value: z.union([z.string(), z.object({ command: z.string(), port: z.number().int().optional(), ready: z.string().optional() })]),
  evidence: z.array(ProjectEvidence).min(1),
});
export type ProjectCandidate = z.infer<typeof ProjectCandidate>;
/** What the detectors read, found, and proposed. Detection only reads files; it never runs anything. */
export const ProjectDetectionView = z.object({
  /** project.json as detected (the first candidate of each field), and its text as it would be written. */
  proposal: ProjectFileData,
  text: z.string(),
  /** Every value found, in precedence order (Node, Rust, Python, Go, Gradle, Make). */
  candidates: z.array(ProjectCandidate),
  manifests: z.array(z.object({ ecosystem: ProjectEcosystem, file: z.string() })),
  workspaces: z.array(z.object({ kind: z.enum(["npm", "pnpm", "yarn", "bun", "cargo", "uv", "go", "gradle"]), members: z.array(z.string()), evidence: ProjectEvidence })),
  problems: z.array(z.object({ file: z.string(), message: z.string() })),
});
/**
 * project.json's standing (R26 trust): `missing`; `unconfirmed` (it's there, say from a cloned
 * repo, and the user hasn't confirmed it); `confirmed` (its SHA-256 is the one the user
 * confirmed, recorded outside the workspace); `changed` (confirmed once, edited since); or
 * `invalid` (it doesn't parse or match its schema).
 */
export const ProjectFileStatus = z.enum(["missing", "unconfirmed", "confirmed", "changed", "invalid"]);
export type ProjectFileStatus = z.infer<typeof ProjectFileStatus>;
export const ProjectState = z
  .object({
    /** The file's absolute path. */
    path: z.string(),
    status: ProjectFileStatus,
    /** The file's text and SHA-256 now, or null without one. Send the hash back to save. */
    current: z.object({ text: z.string(), sha256: SpecSha256 }).nullable(),
    /** Why the file can't be used as it is (parse and schema problems, a newer version). */
    problems: z.array(z.string()),
    /** The last confirmation: the text's SHA-256 and when. */
    confirmed: SpecApproval.nullable(),
    /** The commands the verifier may run: the file's, and only while it's `confirmed`. */
    commands: ProjectFileData.nullable(),
    detected: ProjectDetectionView,
  })
  .meta({ id: "ProjectState" });
export type ProjectState = z.infer<typeof ProjectState>;
/**
 * Confirm project.json as `text` (the proposal, the file as it is, or the user's edit). `text` is
 * checked against schemas/v1/project before anything is written. `baseSha256` is the file the
 * user reviewed (null: there was none); if the file on disk isn't that one, nothing is written
 * (409), so an edit made since is never overwritten without being seen.
 */
export const SaveProjectRequest = z
  .object({ text: z.string().min(2).max(65536), baseSha256: SpecSha256.nullable() })
  .strict()
  .meta({ id: "SaveProjectRequest" });
export type SaveProjectRequest = z.infer<typeof SaveProjectRequest>;
export const SaveProjectResult = z.object({ written: z.boolean(), state: ProjectState }).meta({ id: "SaveProjectResult" });
export type SaveProjectResult = z.infer<typeof SaveProjectResult>;

// ── The spec task verifier (task 5.5, R3.5) ──────────────────────────────────────

export const TaskCheckDiagnostic = z.literal("loopback_listener_denied");

/**
 * One verifier check of one attempt. `denied`: the permission policy refused the command (or it
 * asked and nobody allowed it), so it didn't run. `error`: it couldn't start (sandbox, spawn, an
 * unset `$env:` reference). `skipped`: not configured, or an earlier check made it moot.
 * `output` is its stdout and stderr, redacted and cut to the end.
 */
export const TaskCheck = z.object({
  name: TaskCheckName,
  command: z.string(),
  /** `linked`: the task's tests only (project.json `testFilter`); `full`: the whole command. */
  scope: z.enum(["full", "linked"]),
  status: z.enum(["passed", "failed", "timeout", "denied", "error", "skipped"]),
  /** Shell exit code, or null when no command exited. Independent review uses status. */
  exitCode: z.number().int().nullable(),
  durationMs: z.number().int().nonnegative(),
  output: z.string(),
  /** Whether it ran under the OS sandbox (false where there's none, or when it didn't run). */
  sandboxed: z.boolean(),
  /** An allowlisted diagnostic derived by the verifier. */
  diagnostic: TaskCheckDiagnostic.optional(),
});
export type TaskCheck = z.infer<typeof TaskCheck>;

// ── The spec task runner (task 5.5, R3.4–R3.5, R15.4) ─────────────────────────────

/** A task's id in tasks.md: `1`, `1.1`, `2.4b`. */
export const SpecTaskId = z.string().regex(/^\d+(?:\.\d+)*[a-z]?$/, "a task id, for example 2.1");
/**
 * How a task run ended. `passed`: verified and marked completed. `failed`: verification failed
 * `maxAttempts` times. `blocked`: PreTaskExec blocked it, or it couldn't be verified (project.json,
 * the policy). `stopped`: cancelled.
 */
export const TaskOutcome = z.enum(["passed", "failed", "blocked", "stopped"]);
export type TaskOutcome = z.infer<typeof TaskOutcome>;
/** One attempt: a turn of the task's session, then the verifier (null when the turn didn't complete). */
export const TaskAttempt = z.object({
  model: ModelRef.nullable().optional(),
  attempt: z.number().int().positive(),
  turnId: TurnId.nullable(),
  turn: z.enum(["completed", "failed", "interrupted"]),
  verification: z.enum(["passed", "failed", "blocked", "skipped", "stopped"]).nullable(),
  /** In a receipt read back from spec.json, a passed check's `output` is empty and the others' are cut to their last 1,000 characters. */
  checks: z.array(TaskCheck),
  startedAt: z.iso.datetime(),
  durationMs: z.number().int().nonnegative(),
});
export type TaskAttempt = z.infer<typeof TaskAttempt>;
/** How the task's model was picked: the run's request, the task's `_Role:_` chain, the `default` role's chain, or none (the session's default chain). */
export const TaskModelSource = z.enum(["request", "role", "default", "none"]);
export type TaskModelSource = z.infer<typeof TaskModelSource>;
/**
 * A task run's receipt (R15.4). It's kept in the spec's spec.json (`runs`, keyed by the task's id)
 * and written before the task's checkbox is marked. The model is pinned for the whole run.
 */
export const TaskReceipt = z
  .object({
    operationKey: z.uuid().optional(),
    spec: SpecIdSchema,
    root: SpecRoot,
    task: SpecTaskId,
    title: z.string().max(500),
    executor: z.string().regex(/^(mermaide|external:[a-z0-9-]+)$/),
    outcome: TaskOutcome,
    sessionId: SessionId,
    model: ModelRef.nullable(),
    role: z.string().nullable(),
    modelSource: TaskModelSource,
    attempts: z.number().int().nonnegative(),
    maxAttempts: z.number().int().positive(),
    attemptResults: z.array(TaskAttempt),
    /** The last attempt's verification, as spec.json's `verification`. */
    verification: z.enum(["passed", "failed", "skipped"]).nullable(),
    /** Workspace-relative, from the turns' edit journal (what their checkpoints cover). */
    changedFiles: z.array(z.string()),
    hooks: z.object({
      pre: z.object({ decision: z.enum(["run", "block"]), reason: z.string().nullable(), hooks: z.array(z.string()) }),
      /** Null when PostTaskExec didn't fire (a blocked or stopped task). */
      post: z.object({ fired: z.array(z.string()), suppressed: z.array(z.string()) }).nullable(),
    }),
    reason: z.string().max(2000).nullable(),
    /** The `task` attention card it raised, if any. */
    attentionId: AttentionId.nullable(),
    startedAt: z.iso.datetime(),
    at: z.iso.datetime(),
    durationMs: z.number().int().nonnegative(),
  })
  .meta({ id: "TaskReceipt" });
export type TaskReceipt = z.infer<typeof TaskReceipt>;
export const SpecTaskParams = z.object({ id: SpecIdSchema, task: SpecTaskId });
/**
 * Run one task (a task with sub-tasks runs its required sub-tasks in order), or every required
 * task not yet completed. `model` pins the task sessions' model; without it the task's `_Role:_`
 * chain, then the `default` role's, decide. `maxAttempts` overrides spec.json's (default 3).
 */
export const RunSpecTasksRequest = z
  .object({ model: ModelRef.nullable().optional(), maxAttempts: z.number().int().min(1).max(10).optional(), operationKey: z.uuid().optional(), inputHash: z.string().regex(/^[a-f0-9]{64}$/).optional() })
  .strict()
  .meta({ id: "RunSpecTasksRequest" });
export type RunSpecTasksRequest = z.input<typeof RunSpecTasksRequest>;
/**
 * A spec's task run now: idle (`mode` null), one task, or "Run all" with the tasks still queued.
 * `graphProblem`: why tasks.md's Task Dependency Graph wasn't read as it's written (the run then
 * uses what it could read, or list order), or null.
 */
export const SpecRunState = z
  .object({
    operationKey: z.uuid().optional(),
    id: SpecIdSchema,
    root: SpecRoot,
    mode: z.enum(["task", "all"]).nullable(),
    current: z.object({ task: SpecTaskId, sessionId: SessionId.nullable(), turnId: TurnId.nullable(), attempt: z.number().int().nonnegative() }).nullable(),
    queue: z.array(SpecTaskId),
    graphProblem: z.string().nullable(),
    activity: z.object({ turnId: TurnId, tools: z.array(z.object({ id: z.string().min(1).max(200), name: z.string().min(1).max(200), status: ToolCallStatus }).strict()).max(100), truncated: z.boolean() }).strict().optional(),
  })
  .meta({ id: "SpecRunState" });
export type SpecRunState = z.infer<typeof SpecRunState>;
export const StopSpecTasksQuery = z.object({ root: SpecRoot.optional(), operationKey: z.uuid().optional() }).strict();
export const SpecRunQuery = z.object({ root: SpecRoot.optional(), activity: z.literal("tools").optional() }).strict();
/** `stopped`: a run was running and is now cancelled (it ends with a `stopped` task event). */
export const StopSpecRunResult = z.object({ stopped: z.boolean(), run: SpecRunState }).meta({ id: "StopSpecRunResult" });
export type StopSpecRunResult = z.infer<typeof StopSpecRunResult>;
export const TaskReceiptQuery = z.object({ root: SpecRoot.optional(), task: SpecTaskId.optional() }).strict().meta({ id: "TaskReceiptQuery" });
/** The spec's recorded runs (one task's with `task`), oldest first. */
export const TaskReceiptList = z.object({ receipts: z.array(TaskReceipt) }).meta({ id: "TaskReceiptList" });
export type TaskReceiptList = z.infer<typeof TaskReceiptList>;
/** A project's property-testing library (project.json `propertyTests`). */
export const PropertyTestFramework = z.enum(["fast-check", "hypothesis", "proptest", "jqwik"]);
export type PropertyTestFramework = z.infer<typeof PropertyTestFramework>;
/** An acceptance criterion that describes a testable property (R3.6) and has no property-test task yet. */
export const PropertyTestOffer = z
  .object({
    /** The criterion's id, `N.M`. */
    criterion: z.string(),
    text: z.string(),
    /** The phrase that makes it a property ("for any", "round-trip", "idempotent", …). */
    phrase: z.string(),
    /** The first task that references the criterion, if any: the offered task goes next to it (a sibling, or a sub-task of a top-level task). */
    task: SpecTaskId.nullable(),
    /** The project's property-testing library: project.json's `propertyTests`, else detected from the manifests; null when neither says. */
    framework: PropertyTestFramework.nullable(),
  })
  .meta({ id: "PropertyTestOffer" });
export type PropertyTestOffer = z.infer<typeof PropertyTestOffer>;
export const PropertyTestOfferList = z.object({ offers: z.array(PropertyTestOffer) }).meta({ id: "PropertyTestOfferList" });
export type PropertyTestOfferList = z.infer<typeof PropertyTestOfferList>;
/** Accept offers: each criterion gets an optional `[ ]*` property-test task in tasks.md. */
export const AddPropertyTestsRequest = z
  .object({ criteria: z.array(z.string().regex(/^\d+\.\d+$/, "a criterion id, for example 3.6")).min(1).max(100) })
  .strict()
  .meta({ id: "AddPropertyTestsRequest" });
export type AddPropertyTestsRequest = z.input<typeof AddPropertyTestsRequest>;
/** The tasks added (criterion → new task id), and the offers left. */
export const AddPropertyTestsResult = z
  .object({ added: z.array(z.object({ criterion: z.string(), task: SpecTaskId })), offers: z.array(PropertyTestOffer) })
  .meta({ id: "AddPropertyTestsResult" });
export type AddPropertyTestsResult = z.infer<typeof AddPropertyTestsResult>;
/**
 * The SSE event as a spec's task run moves on. Its data is `TaskEvent`: `started` (a task's
 * session is ready), `attempt` (a turn of it started), `verified` (the verifier answered),
 * `finished` (its receipt is written), then the run's end: `stopped` (cancelled) or `ended`.
 * Refetch the run state or the receipts for more.
 */
export const TASK_EVENT = "mermaide.task";
const taskEventSpec = { id: SpecIdSchema, root: SpecRoot };
export const TaskEvent = z.discriminatedUnion("reason", [
  z.object({ ...taskEventSpec, reason: z.literal("started"), mode: z.enum(["task", "all"]), task: SpecTaskId, sessionId: SessionId, model: ModelRef.nullable() }),
  z.object({ ...taskEventSpec, reason: z.literal("attempt"), task: SpecTaskId, sessionId: SessionId, turnId: TurnId, attempt: z.number().int().positive(), maxAttempts: z.number().int().positive() }),
  z.object({ ...taskEventSpec, reason: z.literal("verified"), task: SpecTaskId, sessionId: SessionId, attempt: z.number().int().positive(), verification: z.enum(["passed", "failed", "blocked", "skipped", "stopped"]), failedChecks: z.array(TaskCheckName) }),
  z.object({ ...taskEventSpec, reason: z.literal("finished"), task: SpecTaskId, sessionId: SessionId, outcome: TaskOutcome, attempts: z.number().int().nonnegative(), attentionId: AttentionId.nullable(), receiptSaved: z.boolean() }),
  z.object({ ...taskEventSpec, reason: z.literal("stopped"), task: SpecTaskId.nullable() }),
  z.object({ ...taskEventSpec, reason: z.literal("ended"), outcome: z.enum(["done", "stopped_on_failure"]), failedTask: SpecTaskId.nullable() }),
]);
export type TaskEvent = z.infer<typeof TaskEvent>;
// ── The Bug Fix workflow (task 5.6, R3.8) ─────────────────────────────────────────
/**
 * A Bug Fix spec's two runs. `reproduce`: the reproduction bugfix.md records has to fail on the
 * unfixed code (else the agent is told and tries again). `fix`: after the agent's fix, the
 * reproduction has to pass and the confirmed project.json's suite (build, test, typecheck, lint)
 * too; only then is the spec done.
 */
export const BugfixStage = z.enum(["reproduce", "fix"]);
export type BugfixStage = z.infer<typeof BugfixStage>;
/** One attempt: the agent's turn (null when the attempt only ran bugfix.md's reproduction), the reproduction, and for the fix the suite. */
export const BugfixAttempt = z.object({
  attempt: z.number().int().positive(),
  turnId: TurnId.nullable(),
  turn: z.enum(["completed", "failed", "interrupted"]).nullable(),
  reproduction: TaskCheck.nullable(),
  /** The suite's verification (the fix only). */
  verification: z.enum(["passed", "failed", "blocked", "skipped", "stopped"]).nullable(),
  checks: z.array(TaskCheck),
  startedAt: z.iso.datetime(),
  durationMs: z.number().int().nonnegative(),
});
export type BugfixAttempt = z.infer<typeof BugfixAttempt>;
/**
 * A Bug Fix run's receipt, kept in spec.json (`bugfix.runs`). `before` is the reproduction on the
 * unfixed code and `after` its run after the fix. In a receipt read back from spec.json, a passed
 * check's output is empty and the others' are cut to their last 1,000 characters.
 */
export const BugfixReceipt = z
  .object({
    spec: SpecIdSchema,
    root: SpecRoot,
    stage: BugfixStage,
    outcome: TaskOutcome,
    sessionId: SessionId.nullable(),
    model: ModelRef.nullable(),
    attempts: z.number().int().nonnegative(),
    maxAttempts: z.number().int().positive(),
    attemptResults: z.array(BugfixAttempt),
    /** The reproduction command (bugfix.md's Reproduction `Command:` line), or null when there was none. */
    command: z.string().nullable(),
    before: TaskCheck.nullable(),
    after: TaskCheck.nullable(),
    changedFiles: z.array(z.string()),
    reason: z.string().max(2000).nullable(),
    attentionId: AttentionId.nullable(),
    startedAt: z.iso.datetime(),
    at: z.iso.datetime(),
    durationMs: z.number().int().nonnegative(),
  })
  .meta({ id: "BugfixReceipt" });
export type BugfixReceipt = z.infer<typeof BugfixReceipt>;
/**
 * A Bug Fix spec now. `reproduction.recorded` is the last run of the reproduction on unfixed code;
 * `ready` says whether bugfix.md can be approved: it has a Root Cause and a reproduction command,
 * and that command failed on the unfixed code (`problem` says what's missing).
 */
export const BugfixState = z
  .object({
    id: SpecIdSchema,
    root: SpecRoot,
    phase: SpecPhaseName,
    running: z.object({ stage: BugfixStage, sessionId: SessionId.nullable(), turnId: TurnId.nullable(), attempt: z.number().int().nonnegative() }).nullable(),
    reproduction: z.object({
      command: z.string().nullable(),
      rootCause: z.boolean(),
      /** `files`: the reproduction's files pinned by SHA-256 when it ran; the fix counts only while they still match. */
      recorded: z.object({ command: z.string(), sha256: SpecSha256, files: z.array(z.object({ path: z.string(), sha256: SpecSha256 })), before: TaskCheck, at: z.iso.datetime() }).nullable(),
      ready: z.boolean(),
      problem: z.string().nullable(),
    }),
    receipts: z.array(BugfixReceipt),
  })
  .meta({ id: "BugfixState" });
export type BugfixState = z.infer<typeof BugfixState>;
/**
 * Start a Bug Fix run. `prompt`: the bug, for a reproduction whose bugfix.md isn't written yet.
 * `model` pins the agent's model; `maxAttempts` overrides spec.json's (default 3).
 */
export const RunBugfixRequest = z
  .object({ prompt: z.string().trim().min(1).max(100_000).optional(), model: ModelRef.nullable().optional(), maxAttempts: z.number().int().min(1).max(10).optional() })
  .strict()
  .meta({ id: "RunBugfixRequest" });
export type RunBugfixRequest = z.input<typeof RunBugfixRequest>;
export const StopBugfixResult = z.object({ stopped: z.boolean(), state: BugfixState }).meta({ id: "StopBugfixResult" });
export type StopBugfixResult = z.infer<typeof StopBugfixResult>;
/**
 * The SSE event as a Bug Fix run moves on. Its data is `BugfixEvent`: `started`, `attempt` (a
 * turn of the agent started), `checked` (the reproduction ran, and for the fix the suite), then
 * `finished` (its receipt is written).
 */
export const BUGFIX_EVENT = "mermaide.bugfix";
const bugfixEventSpec = { id: SpecIdSchema, root: SpecRoot, stage: BugfixStage };
export const BugfixEvent = z.discriminatedUnion("reason", [
  z.object({ ...bugfixEventSpec, reason: z.literal("started"), sessionId: SessionId.nullable(), maxAttempts: z.number().int().positive() }),
  z.object({ ...bugfixEventSpec, reason: z.literal("attempt"), sessionId: SessionId, turnId: TurnId, attempt: z.number().int().positive(), maxAttempts: z.number().int().positive() }),
  z.object({
    ...bugfixEventSpec,
    reason: z.literal("checked"),
    attempt: z.number().int().positive(),
    reproduction: TaskCheck.shape.status.nullable(),
    verification: z.enum(["passed", "failed", "blocked", "skipped", "stopped"]).nullable(),
    failedChecks: z.array(TaskCheckName),
  }),
  z.object({ ...bugfixEventSpec, reason: z.literal("finished"), outcome: TaskOutcome, attempts: z.number().int().nonnegative(), attentionId: AttentionId.nullable(), receiptSaved: z.boolean() }),
]);
export type BugfixEvent = z.infer<typeof BugfixEvent>;
export const HookList = z
  .object({
    hooks: z.array(HookView),
    /** Hook files and entries that don't load, with the file and a JSON pointer. */
    problems: z.array(z.object({ file: z.string(), path: z.string(), message: z.string() })),
    /** Where new hooks go per scope (`.mermaide/hooks`). */
    folders: z.object({ workspace: z.string(), user: z.string() }),
    starters: z.array(HookStarter),
    project: ProjectCommandsView,
    /** Mermaide's tool names and the connector aliases that match them, for matcher suggestions. */
    tools: z.array(z.object({ name: z.string(), aliases: z.array(z.string()) })),
  })
  .meta({ id: "HookList" });
export type HookList = z.infer<typeof HookList>;
/** A hook file's name in `.mermaide/hooks/`, without `.json`. */
export const HookFileName = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/, "a file name: letters, digits, dots, dashes, underscores");
/** The entry is checked against schemas/v1/hooks by the Core, so a bad one is a 400 with the schema's problems. */
const HookEntryInput = z.record(z.string(), z.unknown());
export const HookChangeRequest = z
  .discriminatedUnion("op", [
    z.object({ op: z.literal("create"), scope: ConfigScope, file: HookFileName.optional(), hook: HookEntryInput }).strict(),
    z.object({ op: z.literal("update"), id: z.string().min(1).max(1024), hook: HookEntryInput }).strict(),
    z.object({ op: z.literal("setEnabled"), id: z.string().min(1).max(1024), enabled: z.boolean() }).strict(),
    z.object({ op: z.literal("delete"), id: z.string().min(1).max(1024) }).strict(),
  ])
  .meta({ id: "HookChangeRequest" });
export type HookChangeRequest = z.infer<typeof HookChangeRequest>;
export const HookChangeResult = z
  .object({ list: HookList, file: z.string(), /** The created or changed hook's id; null after a delete. */ id: z.string().nullable() })
  .meta({ id: "HookChangeResult" });
export type HookChangeResult = z.infer<typeof HookChangeResult>;
export const HookDraftRequest = z
  .object({ description: z.string().trim().min(1).max(4000), scope: ConfigScope, file: HookFileName.optional(), /** The chat's session: its pinned local model keeps the draft on local models. */ sessionId: SessionId.optional() })
  .strict()
  .meta({ id: "HookDraftRequest" });
export type HookDraftRequest = z.infer<typeof HookDraftRequest>;
export const HookDraft = z
  .discriminatedUnion("status", [
    z.object({
      status: z.literal("drafted"),
      hook: HookEntry,
      scope: ConfigScope,
      /** The target file, and its name for `POST /hooks` (`create` with this `file`). */
      file: z.string(),
      fileName: z.string(),
      /** The file now (null when it doesn't exist) and after the hook is added. Nothing is written until the user accepts. */
      before: z.string().nullable(),
      after: z.string(),
      attempts: z.number().int().positive(),
    }),
    z.object({ status: z.literal("invalid"), issues: z.array(z.string()), attempts: z.number().int().positive(), raw: z.string() }),
  ])
  .meta({ id: "HookDraft" });
export type HookDraft = z.infer<typeof HookDraft>;
export const HookRunRequest = z.object({ id: z.string().min(1).max(1024) }).strict().meta({ id: "HookRunRequest" });
export const HookRunResult = HookLastRun.extend({ id: z.string(), stdout: z.string(), stderr: z.string() }).meta({ id: "HookRunResult" });
export type HookRunResult = z.infer<typeof HookRunResult>;

/** MCP servers (R6, task 4.7): a server's name as settings/mcp.json allows it (it also names its tools and keychain entry). */
export const McpServerName = z.string().regex(/^[A-Za-z0-9._-]{1,128}$/, "letters, digits, '.', '_', and '-'");
export const McpServerParams = z.object({ name: McpServerName }).meta({ id: "McpServerParams" });
/** A server's connection now. `needs_auth` means a remote server wants the user to sign in (POST …/sign-in gives the URL). */
export const McpServerState = z
  .discriminatedUnion("kind", [
    z.object({ kind: z.literal("disabled") }),
    z.object({ kind: z.literal("connecting") }),
    z.object({ kind: z.literal("connected"), since: z.string() }),
    /** The error, with a redacted stderr tail for a stdio server. */
    z.object({ kind: z.literal("failed"), error: z.string(), at: z.string() }),
    z.object({ kind: z.literal("needs_auth") }),
  ])
  .meta({ id: "McpServerState" });
export type McpServerState = z.infer<typeof McpServerState>;
export const McpServerView = z
  .object({
    name: McpServerName,
    scope: ConfigScope,
    /** The settings/mcp.json entry that won (Kiro's through its connector), and the ones it overrides. */
    source: ConfigSource,
    overridden: z.array(ConfigSource),
    transport: z.enum(["stdio", "http"]),
    /** A stdio server with `sandbox: true` runs in the OS sandbox. */
    sandboxed: z.boolean(),
    autoApprove: z.array(z.string()),
    /** Whether it's on now: the file's `disabled`, unless enable or disable changed it in this Core run. */
    enabled: z.boolean(),
    enabledOverride: z.boolean().nullable(),
    state: McpServerState,
    /** The connected server's tools (empty otherwise). */
    tools: z.array(z.object({ name: z.string(), description: z.string().nullable() })),
    /** Tokens its tool schemas add to every model call (approx., counted once per connection; 0 unless connected). */
    schemaTokens: z.number().int().nonnegative(),
  })
  .meta({ id: "McpServerView" });
export type McpServerView = z.infer<typeof McpServerView>;
export const McpServerList = z
  .object({
    servers: z.array(McpServerView),
    /** Entries the manager can't use (a bad name or shape), with their file. */
    problems: z.array(z.object({ name: z.string(), source: ConfigSource, message: z.string() })),
  })
  .meta({ id: "McpServerList" });
export type McpServerList = z.infer<typeof McpServerList>;
/** A remote server's sign-in: open `authorizationUrl` in the browser; null when it connected without one. */
export const McpSignIn = z.object({ server: McpServerView, authorizationUrl: z.string().nullable() }).meta({ id: "McpSignIn" });
export type McpSignIn = z.infer<typeof McpSignIn>;
/** The schema token meter's settings (R6.5): the total that triggers suggestions, and how long without a call counts as unused. */
export const McpMeterQuery = z
  .object({
    thresholdTokens: z.coerce.number().int().min(1).max(10_000_000).default(8000),
    unusedDays: z.coerce.number().int().min(1).max(365).default(7),
  })
  .strict()
  .meta({ id: "McpMeterQuery" });
export type McpMeterQuery = z.infer<typeof McpMeterQuery>;
/**
 * What each server's tool schemas cost per model call (estimated, like the steering meter) and
 * when its tools were last called (from the stored tool calls). Over the threshold, the
 * connected servers with schema tokens and no call in `unusedDays` are suggested for disabling,
 * largest first.
 */
export const McpMeter = z
  .object({
    approx: z.literal(true),
    totalTokens: z.number().int().nonnegative(),
    thresholdTokens: z.number().int().positive(),
    overThreshold: z.boolean(),
    unusedDays: z.number().int().positive(),
    servers: z.array(
      z.object({
        name: McpServerName,
        tokens: z.number().int().nonnegative(),
        /** Calls to its tools in the last `unusedDays`. */
        recentCalls: z.number().int().nonnegative(),
        lastUsedAt: z.string().nullable(),
        unused: z.boolean(),
      }),
    ),
    suggestions: z.array(z.object({ name: McpServerName, tokens: z.number().int().nonnegative(), lastUsedAt: z.string().nullable() })),
  })
  .meta({ id: "McpMeter" });
export type McpMeter = z.infer<typeof McpMeter>;
/** The starter MCP pack (R6.6, registry/mcp-starter.json): the entries and where each is already defined. */
export const McpStarterView = z
  .object({
    id: McpServerName,
    name: z.string(),
    description: z.string(),
    /** `starter` is the pack itself; `add-on` is optional (hosted docs services, R6.6). */
    category: z.enum(["starter", "add-on"]),
    license: z.string(),
    source: z.string(),
    transport: z.enum(["stdio", "http"]),
    /** The `$env:` names it needs (keychain entries or environment variables); empty when it needs none. */
    keys: z.array(z.string()),
    /** The scopes whose MCP config already has a server by this name. */
    installed: z.array(ConfigScope),
  })
  .meta({ id: "McpStarterView" });
export type McpStarterView = z.infer<typeof McpStarterView>;
export const McpStarterList = z.object({ entries: z.array(McpStarterView) }).meta({ id: "McpStarterList" });
export type McpStarterList = z.infer<typeof McpStarterList>;
export const McpStarterInstallRequest = z.object({ id: McpServerName, scope: ConfigScope }).strict().meta({ id: "McpStarterInstallRequest" });
export type McpStarterInstallRequest = z.infer<typeof McpStarterInstallRequest>;
export const McpStarterInstallResult = z.object({ id: McpServerName, scope: ConfigScope, path: z.string() }).meta({ id: "McpStarterInstallResult" });
export type McpStarterInstallResult = z.infer<typeof McpStarterInstallResult>;
/** The event sent whenever a server's status or tools change; data is each server's name and state kind. Refetch GET /mcp/servers. */
export const MCP_STATUS_EVENT = "mcp.status";
export const McpStatusEvent = z.object({ servers: z.array(z.object({ name: z.string(), state: z.string(), tools: z.number().int().nonnegative() })) });
export type McpStatusEvent = z.infer<typeof McpStatusEvent>;

// ── Privacy (R24.2, R24.3): the egress audit log and local-only mode ─────────────
export const EgressLogOutcome = z.enum(["ok", "blocked", "error", "aborted"]);
export type EgressLogOutcome = z.infer<typeof EgressLogOutcome>;
/**
 * `GET /mermaide/v1/egress/log`: a page of the audit log, newest first. `from` is inclusive and
 * `to` exclusive. `host` matches `host` or `host:port`, case-insensitive; `purpose` matches
 * exactly, or a family without the colon (`mcp` covers every `mcp:<server>`). `cursor` is the
 * previous page's `nextCursor`. `summary=false` skips the per-host summary (for later pages).
 */
export const EgressLogQuery = z
  .object({
    from: z.iso.datetime().optional(),
    to: z.iso.datetime().optional(),
    host: z.string().trim().min(1).max(300).optional(),
    purpose: z.string().trim().min(1).max(200).optional(),
    session: z.string().trim().min(1).max(200).optional(),
    outcome: EgressLogOutcome.optional(),
    limit: z.coerce.number().int().min(1).max(500).default(100),
    cursor: z.coerce.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
    summary: z.enum(["true", "false"]).default("true"),
  })
  .strict()
  .meta({ id: "EgressLogQuery" });
export type EgressLogQuery = z.output<typeof EgressLogQuery>;
/** One request that left the machine. Bodies, headers, paths, and query strings are never logged. */
export const EgressLogRecord = z
  .object({
    at: z.string(),
    host: z.string(),
    method: z.string(),
    purpose: z.string(),
    sessionId: z.string().nullable(),
    status: z.number().int().nullable(),
    bytesOut: z.number().nonnegative(),
    bytesIn: z.number().nonnegative(),
    durationMs: z.number().nonnegative(),
    outcome: EgressLogOutcome,
    error: z.string().optional(),
  })
  .meta({ id: "EgressLogRecord" });
export type EgressLogRecord = z.infer<typeof EgressLogRecord>;
export const EgressSummaryRow = z
  .object({
    host: z.string(),
    purpose: z.string(),
    requests: z.number().int().positive(),
    blocked: z.number().int().nonnegative(),
    /** Errors and aborted requests. */
    failed: z.number().int().nonnegative(),
    bytesIn: z.number().nonnegative(),
    bytesOut: z.number().nonnegative(),
    lastAt: z.string(),
  })
  .meta({ id: "EgressSummaryRow" });
export type EgressSummaryRow = z.infer<typeof EgressSummaryRow>;
export const EgressLogPage = z
  .object({
    records: z.array(EgressLogRecord),
    /** Pass as `cursor` for the next, older page; null at the start of the log. */
    nextCursor: z.number().int().nonnegative().nullable(),
    /** Lines in the scanned range that weren't a record. */
    malformed: z.number().int().nonnegative(),
    logBytes: z.number().int().nonnegative(),
    scannedBytes: z.number().int().nonnegative(),
    /** Per host and purpose over the whole filter, most recent first; null with `summary=false`. */
    summary: z.array(EgressSummaryRow).nullable(),
    /** False when the summary stopped at its scan cap (the newest 64 MiB of the log) or row cap. */
    summaryComplete: z.boolean(),
  })
  .meta({ id: "EgressLogPage" });
export type EgressLogPage = z.infer<typeof EgressLogPage>;
/** A host the Core may still reach in local-only mode: a name or an address, no scheme, port, or path. */
export const LocalOnlyHost = z
  .string()
  .trim()
  .min(1)
  .max(253)
  .regex(/^(\[[0-9A-Fa-f:.]+\]|[0-9A-Fa-f:.]*:[0-9A-Fa-f:.]*|[A-Za-z0-9_](?:[A-Za-z0-9_.-]*[A-Za-z0-9_])?)$/, "a host name or address, for example gpu.lan or 10.0.0.5");
/** Local-only mode (R24.3) as the Core applies it now. */
export const NetworkMode = z.object({ localOnly: z.boolean(), allowHosts: z.array(z.string()) }).meta({ id: "NetworkMode" });
export type NetworkMode = z.infer<typeof NetworkMode>;
/** `PUT /mermaide/v1/network`: the IDE's `mermaide.network.localOnly` and `localOnlyAllowHosts` settings. */
export const PutNetworkModeRequest = z
  .object({ localOnly: z.boolean(), allowHosts: z.array(LocalOnlyHost).max(100) })
  .strict()
  .meta({ id: "PutNetworkModeRequest" });
export type PutNetworkModeRequest = z.infer<typeof PutNetworkModeRequest>;
/** `cut`: requests and sandbox tunnels already open to hosts local-only mode now blocks, which were closed. */
export const NetworkModeResult = z.object({ mode: NetworkMode, cut: z.number().int().nonnegative() }).meta({ id: "NetworkModeResult" });
export type NetworkModeResult = z.infer<typeof NetworkModeResult>;
