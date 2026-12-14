import { autoSendActions } from "./auto-send.ts";
import type { MarketplacePort } from "./marketplace.ts";
import { MarketplaceQuery, PrepareMarketplace, ApplyMarketplace, MarketplaceReportRequest, MarketplaceEditorQuery } from "@mermaide/protocol";
import{PutCrewSettings,CrewDispatch,CrewCardParams}from"@mermaide/protocol";
import type{CrewPort}from"./crew.ts";
import { AuditQuery, type AuditPage } from "@mermaide/protocol";
import {MemoryOutcomeRequest,TurnId as MemorySourceTurnId} from "@mermaide/protocol";
import {MemoryDraft,MemorySettings,DraftMemory,EditMemory,ReviewMemory,RemoveMemory,MemoryParams} from "@mermaide/protocol";
import type {MemoryPort} from "./memory.ts";
import { MonitorDefinition, MonitorParams, MonitorControl, MonitorRevision, type MonitorRecord } from "@mermaide/protocol";
import { ok, JobParams, PutJobControl } from "@mermaide/protocol";
import { LocalModelRequest, LocalRecommendations, LocalBenchmarkRequest, LocalBenchmarkResult } from "@mermaide/protocol";
import type { ResearchStore } from "@mermaide/storage";
import { FinishCiRun, err, type CiRunFinal } from "@mermaide/protocol";
import { PlanGitWorkflow, ApplyGitWorkflow, RunGitHook } from '@mermaide/protocol';
import { useGitWorkflow, type GitWorkflowPort } from './git-workflow.ts';
import { StartCodeReview, PutCodeReviewSettings, CodeReviewStop, CodeReviewRun, CodeReviewCancelled, CodeReviewCancelOperation, CodeReviewParams, CodeReviewQuery, CodeReviewSourceQuery } from "@mermaide/protocol";
import { useCodeReview, type CodeReviewPort } from "./code-review.ts";
import { PutBillingConfiguration, BillingSource, ConfirmBillingImport, RefreshBalance, OtlpExportRequest } from "@mermaide/protocol";
import { useBilling, type BillingPort } from "./billing.ts";
import { PutRouting, type AutoRoutingPort } from "@mermaide/protocol";
import { ExternalSettings, ExternalCommand, ExternalParams, ExternalInstallRequest, type ExternalAgentsPort } from "@mermaide/protocol";
import { CompanionPairRequest, CompanionRevokeRequest, CompanionConfirmRequest, CompanionHandoffRequest, type CompanionStatus, type PairingOffer } from "@mermaide/protocol";
import { DataMaintenance } from "@mermaide/protocol";
import { ArtifactParams, SaveArtifact, type Artifact, type ArtifactContent } from "@mermaide/protocol";
import { BoardQueueRequest, BoardParams, BoardStopRequest, BoardInputQuery } from "@mermaide/protocol";
import type { BoardPort } from "./board.ts";
import { StopSpecTasksQuery } from "@mermaide/protocol";
import { SpecRunQuery } from "@mermaide/protocol";
import { WorktreeTaskParams, WorktreeSettings, WorktreePrepareRequest, WorktreeMergeRequest, WorktreeRemoveRequest } from "@mermaide/protocol";
import { withWorktrees, type WorktreesPort } from "./worktrees.ts";
import { getStorage, putRetention } from "./storage.ts";
import type { DataRoots } from "@mermaide/storage";
import type { CommandsPort, Engine, EngineError } from "@mermaide/engine";
import {
  CommandInvocation,
  CommandRequest,
  ApprovalDecisionRequest,
  ApprovalParams,
  AttentionParams,
  buildOpenApiDocument,
  PROTOCOL_VERSION,
  PutSecretRequest,
  SecretParams,
  routes,
  SessionParams,
  TurnParams,
  UsageQuery,
  CacheHealthQuery,
  UsageExportQuery,
  ProviderParams,
  OpenVsxParams,
  OpenVsxQuery,
  PutRolesRequest,
  SpecContentQuery,
  SpecMapQuery,
  PrepareSkillUpdate,
  GenerateCommitMessage,
  ProcessParams,
  KeepProcess,
  type ProcessesPort,
  type CommitMessageResult,
  type SessionId,
  ApplySkillUpdate,
  SkillPlanParams,
  type SkillInventory,
  type SkillUpdatePlan,
  type ApplySkillUpdateResult,
  type SpecMapSnapshot,
  SpecParams,
  SpecPhaseParams,
  CreateSpecRequest,
  StartSpecPhaseRequest,
  ApproveSpecPhaseRequest,
  RequestSpecChangesRequest,
  ExecuteSpecPlanRequest,
  SpecTaskParams,
  RunSpecTasksRequest,
  RunBugfixRequest,
  type BugfixState,
  type StopBugfixResult,
  TaskReceiptQuery,
  AddPropertyTestsRequest,
  type PropertyTestOffer,
  type SpecRunState,
  type StopSpecRunResult,
  type TaskReceipt,
  type SpecActionResult,
  SpecRoot,
  type SpecStatus,
  ReviewTurnParams,
  ReviewHunkParams,
  SnapshotFileQuery,
  PutDiagnosticsRequest,
  ExclusionCheckRequest,
  EgressLogQuery,
  PutNetworkModeRequest,
  type EgressLogPage,
  type NetworkMode,
  type NetworkModeResult,
  PostHookEventsRequest,
  type HookEventsAccepted,
  HookChangeRequest,
  HookDraftRequest,
  HookRunRequest,
  type HookList,
  type HookChangeResult,
  type HookDraft,
  type HookRunResult,
  ConnectorParams,
  McpServerParams,
  BROWSER_PATHS,
  type McpServerList,
  McpMeterQuery,
  McpStarterInstallRequest,
  type McpMeter,
  type McpStarterList,
  type McpStarterInstallResult,
  type McpServerView,
  type McpSignIn,
  PutConnectorModeRequest,
  ResolveConflictRequest,
  type ConnectorList,
  type ConnectorMode,
  type ConnectorModeResult,
  type SyncConflictList,
  type FileDiagnostics,
  type ProviderCheck,
  type ProviderEntry,
  type RoleConfig,
  STREAM_PATHS,
  type CoreStatus,
  type EffectiveConfig,
  type UnmappedConfig,
  type SandboxStatus,
  type ProjectSetupTarget,
  SaveProjectRequest,
  type ProjectState,
  type SaveProjectResult,
  type ErrorCode,
  type ErrorResponse,
  type Result,
  type RouteDefinition,
  type RouteId,
  type ResponseOf,
} from "@mermaide/protocol";
import path from "node:path";
import Fastify, { type FastifyBaseLogger, type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";
import type { CatalogService, ResolvedModel } from "@mermaide/catalog";
import type { Keychain, KeychainError } from "@mermaide/keychain";
import { CACHE_WINDOW_CALLS, cacheHealth, rollupFilter, type TelemetryStore } from "@mermaide/telemetry";
import { listBudgets, putBudget, type BudgetsPort } from "./budgets.ts";
import { getDecisionSettings, putDecisionSettings, getDecisions, getDecisionMetrics, postDecisionFeedback, type DecisionsPort } from "./decisions.ts";
import { createRequestGuard } from "./security.ts";
import { listSpecs, readSpec } from "./specs.ts";
import { eventId, formatEvent, planReplay } from "./stream.ts";

/** How much unsent SSE output one client may queue before its stream is ended (8 MiB). */
export const SSE_BUFFER_LIMIT_BYTES = 8 * 1024 * 1024;
import { z } from "zod";
import type { DoctorReport, SupportPreview, SupportDownload } from "@mermaide/protocol";
import { SupportParams, SupportConfirmation } from "@mermaide/protocol";

export interface CompanionPort {
  status(): CompanionStatus;
  maintenance?(active: boolean): Promise<void>;
  pair(relayUrl: string): Promise<PairingOffer>;
  confirm(input: unknown): Promise<CompanionStatus>;
  revoke(expectedRouteId?: string): Promise<CompanionStatus>;
  handoff(sessionId: SessionId): Promise<CompanionStatus>;
}
export interface ServerOptions {
  readonly companion?: CompanionPort;
  readonly engine: Engine;
  readonly commands?: CommandsPort;
  readonly goalStatus?: (id: import("@mermaide/protocol").SessionId) => import("@mermaide/protocol").SessionGoal | null;
  readonly version: string;
  /** The per-launch bearer token every request must carry. */
  readonly token: string;
  /** Exact `Origin` values allowed to call the Core. Default: none. */
  readonly allowedOrigins?: readonly string[];
  /** The model catalog behind `/mermaide/v1/catalog`. */
  readonly catalog: CatalogService;
  /** The credential store behind `/mermaide/v1/secrets`. */
  readonly secrets: Keychain;
  /** telemetry.db, behind `/mermaide/v1/usage`. */
  readonly telemetry: TelemetryStore;
  readonly routing?: AutoRoutingPort;
  readonly modelSettingsWrite?: <T>(run: () => T) => T;
  readonly budgets?: BudgetsPort;
  readonly finishCiRun?: (id: string) => Promise<Result<CiRunFinal, EngineError>>;
  readonly billing?: BillingPort;
  readonly marketplace?: MarketplacePort;
  readonly additionalPromptTemplates?: () => { id: string; version: string; text: string }[];
  readonly codeReviews?: CodeReviewPort;
  readonly gitWorkflow?: GitWorkflowPort;
  readonly decisions?: DecisionsPort;
  /** Internal advisory caller; no inference endpoint is exposed. */
  readonly decisionAdvisor?: import("@mermaide/engine").DecisionAdvisor;
  readonly decisionSignal?: AbortSignal;
  readonly redactDecisionText?: (text: string) => string;
  readonly autoSendLocalOnly?: (sessionId: SessionId, sourceModel: string | null) => boolean;
  readonly storage?: DataRoots;
  readonly dataMaintenanceBusy?: () => boolean;
  /** The providers behind `/mermaide/v1/providers` (@mermaide/providers ProviderDirectory). */
  readonly providers: ProviderDirectoryPort;
  /** Host-only fixed registry metadata access through the Core egress policy and audit log. */
  readonly openVsxMetadata?: (namespace: string, extension?: string) => Promise<Record<string, unknown>>;
  /** What `GET /mermaide/v1/status` reports. */
  readonly status: Omit<CoreStatus, "version" | "protocol">;
  /** The sandbox behind `GET /mermaide/v1/sandbox` (@mermaide/sandbox Sandbox). Without it the route answers 503. */
  readonly sandbox?: { status(): Omit<SandboxStatus, "layers"> & { readonly layers: readonly string[] } };
  /** The file exclusion (R38, @mermaide/policy's Exclusion) the IDE checks #File and #Folder against. Without it the route answers 503. */
  readonly exclusion?: ExclusionPort;
  /** Where `PUT /mermaide/v1/diagnostics` puts the IDE's diagnostics (@mermaide/lsp DiagnosticsHub). Without it the route answers 503. */
  readonly diagnostics?: DiagnosticsPort;
  /** The config compiler behind `/mermaide/v1/config/*` (@mermaide/config ConfigService). Without it the routes answer 503. */
  readonly config?: ConfigPort;
  /** Connector modes, import, and two-way sync conflicts behind `/mermaide/v1/connectors*` (@mermaide/config connectorsPort). Without it the routes answer 503. */
  readonly connectors?: ConnectorsPort;
  /** Where project setup's drafts go, behind `POST /mermaide/v1/setup` (`/init`). Without it the route answers 503. */
  readonly setup?: SetupPort;
  /** The hooks engine behind `POST /mermaide/v1/hooks/events` (@mermaide/hooks HookService). Without it the route answers 503. */
  readonly hooks?: HookEventsPort;
  /** The Hooks view behind `GET`/`POST /mermaide/v1/hooks`, `/hooks/draft`, and `/hooks/run` (@mermaide/hooks HookManager). Without it the routes answer 503. */
  readonly hookAdmin?: HookAdminPort;
  /** The MCP manager behind `/mermaide/v1/mcp/*` and the OAuth callback (@mermaide/mcp mcpPort). Without it the routes answer 503. */
  readonly mcp?: McpPort;
  /** The egress audit log and local-only mode behind `/mermaide/v1/egress/log` and `/mermaide/v1/network` (@mermaide/egress egressPrivacy). Without it the routes answer 503. */
  readonly privacy?: PrivacyPort;
  /** The spec engine behind `POST /mermaide/v1/specs`, `/specs/:id/status`, and the phase routes (@mermaide/specs SpecEngine). Without it those routes answer 503. */
  readonly specs?: SpecsPort;
  /** Read-only spec coverage projection over full policy-admitted documents. */
  readonly specMap?: { get(id: string, query: SpecMapQuery): Promise<Result<SpecMapSnapshot, EngineError>> };
  /** Reviewed configuration and skill updates; absent hosts answer 503. */
  readonly skills?: SkillsPort;
  readonly worktrees?: WorktreesPort;
  readonly board?: BoardPort;
  readonly externalAgents?: ExternalAgentsPort;
  readonly research?: ResearchStore;
  readonly localModels?: { recommend(input: LocalModelRequest): Promise<Result<LocalRecommendations, EngineError>>; benchmark(input: LocalBenchmarkRequest): Promise<Result<LocalBenchmarkResult, EngineError>> };
  readonly memory?:MemoryPort;
  readonly monitors?: { list(): {monitors:MonitorRecord[]}; create(input:MonitorDefinition): MonitorRecord; remove(id:string,input:{revision:number}):{removed:boolean}; control(id:string,input:import("zod").infer<typeof MonitorControl>):MonitorRecord };
  readonly jobs?: { list(): import("@mermaide/protocol").JobList; control(paused: boolean): {paused:boolean;ready:boolean}; cancel(id: string): {cancelled:boolean} };
  readonly crew?:CrewPort;
  readonly audit?: {page(query:import("zod").infer<typeof AuditQuery>):AuditPage};
  readonly doctor?: { report(): Promise<Result<DoctorReport, EngineError>>; prepare(): Promise<Result<SupportPreview, EngineError>>; download(id: string, digest: string): Promise<Result<SupportDownload, EngineError>> };
  readonly diagnosticsOnly?: boolean;
  readonly artifacts?: { list(id: SessionId): Artifact[]; get(id: SessionId, artifact: string): ArtifactContent | undefined; save(id: SessionId, request: SaveArtifact): Artifact };
  readonly boardSource?: { capture(target: { spec: string; root: ".kiro/specs" | ".mermaide/specs"; task: string }): Promise<string> };
  readonly processes?: ProcessesPort;
  readonly editor?: { generate(request: GenerateCommitMessage): Promise<CommitMessageResult> };
  readonly endSession?: (id: SessionId) => Promise<void>;
  /** Project commands behind `GET`/`PUT /mermaide/v1/project` (@mermaide/project ProjectService). Without it the routes answer 503. */
  readonly project?: ProjectPort;
  /** The spec task runner behind `/mermaide/v1/specs/:id/tasks/*`, `/run`, and `/receipts` (@mermaide/specs TaskRunner). Without it those routes answer 503. */
  readonly tasks?: TasksPort;
  /** The Bug Fix runs behind `/mermaide/v1/specs/:id/bugfix/*` (@mermaide/specs BugfixRunner, R3.8). Without it those routes answer 503. */
  readonly bugfix?: BugfixPort;
  /** Property-test offers behind `/mermaide/v1/specs/:id/property-tests` (@mermaide/specs PropertyTests, R3.6). Without it those routes answer 503. */
  readonly propertyTests?: PropertyTestsPort;
  readonly logger?: FastifyBaseLogger;
}

/**
 * What the server needs for `.mermaide/project.json` (task 5.4). `save` throws an error with
 * `kind` (invalid_input, conflict) for a request it refuses; anything else (I/O) is a 503.
 */
export interface SkillsPort {
  inventory(): Promise<SkillInventory>;
  prepare(request: PrepareSkillUpdate): Promise<SkillUpdatePlan>;
  plan(id: string): SkillUpdatePlan;
  apply(id: string, request: ApplySkillUpdate): Promise<ApplySkillUpdateResult>;
}

export interface ProjectPort {
  state(): ProjectState;
  save(request: SaveProjectRequest): SaveProjectResult;
}

/** A spec by folder name; without a root, `.mermaide/specs` first, then `.kiro/specs`. */
type SpecTarget = { readonly id: string; readonly root?: z.output<typeof SpecRoot> | undefined };
type SpecDocument = z.output<typeof SpecPhaseParams>["phase"];
/** What the server needs from the spec engine (@mermaide/specs SpecEngine, R3). */
export interface SpecsPort {
  create(input: z.output<typeof CreateSpecRequest>): Result<SpecActionResult, EngineError>;
  status(target: SpecTarget): Result<SpecStatus, EngineError>;
  start(target: SpecTarget, document: SpecDocument, request: z.output<typeof StartSpecPhaseRequest>): Result<SpecActionResult, EngineError>;
  approve(target: SpecTarget, document: SpecDocument, request: z.output<typeof ApproveSpecPhaseRequest>): Result<SpecActionResult, EngineError>;
  requestChanges(target: SpecTarget, document: SpecDocument, request: z.output<typeof RequestSpecChangesRequest>): Result<SpecActionResult, EngineError>;
  /** "Approve and execute" a Plan spec (R3.8): approve plan.md if it's up for review, then a build turn with the approved plan attached. */
  execute(target: SpecTarget, request: z.output<typeof ExecuteSpecPlanRequest>): Result<SpecActionResult, EngineError>;
}

/**
 * What the server needs from the spec task runner (task 5.5, R3.4, R3.5). `startTask` and
 * `startAll` return once the run is running (or refused: 404 unknown spec or task, 409 while it
 * runs or before tasks.md is approved, 400 a bad `maxAttempts`); `mermaide.task` events follow.
 */
export interface TasksPort {
  startTask(target: SpecTarget & { readonly task: string }, request: z.output<typeof RunSpecTasksRequest>): Result<{ readonly state: SpecRunState }, EngineError>;
  startAll(target: SpecTarget, request: z.output<typeof RunSpecTasksRequest>): Result<{ readonly state: SpecRunState }, EngineError>;
  stop(target: SpecTarget, operationKey?: string): Result<StopSpecRunResult, EngineError>;
  state(target: SpecTarget): Result<SpecRunState, EngineError>;
  receipts(target: SpecTarget, task?: string): Result<TaskReceipt[], EngineError>;
}

/**
 * What the server needs for a Bug Fix spec's runs (task 5.6, R3.8). `startReproduce` and
 * `startFix` return once the run is running, or refused (404 unknown spec, 409 in the wrong phase,
 * while it runs, or when the fix can't be verified, 400 a bad `maxAttempts`); `mermaide.bugfix` events follow.
 */
export interface BugfixPort {
  startReproduce(target: SpecTarget, request: z.output<typeof RunBugfixRequest>): Result<{ readonly state: BugfixState }, EngineError>;
  startFix(target: SpecTarget, request: z.output<typeof RunBugfixRequest>): Result<{ readonly state: BugfixState }, EngineError>;
  stop(target: SpecTarget): Result<StopBugfixResult, EngineError>;
  state(target: SpecTarget): Result<BugfixState, EngineError>;
}

/** What the server needs for property-test offers (task 5.5, R3.6): list them, and add a task for each accepted criterion. */
export interface PropertyTestsPort {
  offers(target: SpecTarget): Result<PropertyTestOffer[], EngineError>;
  add(target: SpecTarget, criteria: readonly string[]): Result<{ readonly added: readonly { readonly criterion: string; readonly task: string }[]; readonly offers: readonly PropertyTestOffer[] }, EngineError>;
}

/** What the Privacy page needs (R24.2, R24.3). `log` may throw on an unreadable file (a 503). */
export interface PrivacyPort {
  log(query: EgressLogQuery): EgressLogPage;
  mode(): NetworkMode;
  setMode(request: PutNetworkModeRequest): NetworkModeResult;
}

/** A refused MCP request: unknown server (404), a request that can't apply now (400), or a server that failed (502). */
export type McpPortError = { readonly kind: "not_found" | "invalid_input" | "failed" | "conflict" | "storage"; readonly message: string };
type McpPortResult<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: McpPortError };
/** What the server needs from the MCP manager. */
export interface McpPort {
  list(): McpServerList;
  enable(name: string): Promise<McpPortResult<McpServerView>>;
  disable(name: string): Promise<McpPortResult<McpServerView>>;
  reconnect(name: string): Promise<McpPortResult<McpServerView>>;
  signIn(name: string): Promise<McpPortResult<McpSignIn>>;
  /** The OAuth redirect: finish the sign-in whose `state` this is. The state works once. */
  completeSignIn(input: { readonly state: string; readonly code: string }): Promise<McpPortResult<McpServerView>>;
  /** The OAuth redirect carried an error instead of a code. */
  abandonSignIn(input: { readonly state: string; readonly error: string }): McpPortResult<McpServerView>;
  /** The schema token meter (R6.5). */
  meter(query: McpMeterQuery): McpMeter;
  /** The starter pack (R6.6) and where each entry is already defined. */
  starters(): McpStarterList;
  /** Add a starter entry to a scope's settings/mcp.json. */
  installStarter(input: McpStarterInstallRequest): Promise<McpPortResult<McpStarterInstallResult>>;
}

/**
 * What the server needs for the Hooks view. A method throws an error with `kind` (not_found,
 * invalid_input, conflict) for a request it refuses; anything else (no model to draft with, I/O)
 * is a 503.
 */
export interface HookAdminPort {
  list(): Promise<HookList>;
  change(request: HookChangeRequest): Promise<HookChangeResult>;
  draft(request: HookDraftRequest): Promise<HookDraft>;
  run(request: { readonly id: string }): Promise<HookRunResult>;
}

/** What the server needs from the hooks engine: take the IDE's file events and fire their hooks after answering. */
export interface HookEventsPort {
  acceptFileEvents(events: PostHookEventsRequest["events"]): HookEventsAccepted;
}

/** What `/init` needs: the workspace root and, compiled fresh, the four targets (@mermaide/steering projectSetupTargets). */
export interface SetupPort {
  readonly root: string;
  targets(): Promise<readonly ProjectSetupTarget[]>;
}
/**
 * What the server needs for the Connectors settings. A method throws an error with `kind`
 * (not_found, invalid_input, conflict) for a request it refuses; anything else is a 503.
 */
export interface ConnectorsPort {
  list(): Promise<ConnectorList>;
  setMode(id: string, mode: ConnectorMode): Promise<ConnectorModeResult>;
  importOnce(id: string): Promise<ConnectorModeResult>;
  conflicts(): Promise<SyncConflictList>;
  resolve(request: ResolveConflictRequest): Promise<SyncConflictList>;
}

/** What the server needs from the config compiler: each call compiles again (unchanged files are cached). */
export interface ConfigPort {
  effective(): Promise<EffectiveConfig>;
  unmapped(): Promise<UnmappedConfig>;
}

/** What the server needs from the Exclusion service. Paths are absolute. */
export interface ExclusionPort {
  readonly workspace: string;
  excluded(absolutePath: string): { readonly excluded: false } | { readonly excluded: true; readonly reason: string };
  ignored(absolutePath: string): boolean;
}

/** What the server needs from the diagnostics hub. */
export interface DiagnosticsPort {
  /** Take the IDE's diagnostics for these files (all of them with `replace`). Paths are workspace-relative. */
  putFromIde(input: { readonly files: readonly FileDiagnostics[]; readonly replace: boolean }): { readonly files: number; readonly diagnostics: number };
}

/** `query` is the route's parsed query schema output (with defaults), or undefined without one. */
export type DirectoryError = { readonly kind: "unknown_provider"; readonly message: string } | { readonly kind: "keychain"; readonly error: KeychainError };
/** What the server needs from the provider directory. */
export interface ProviderDirectoryPort {
  list(): Promise<Result<ProviderEntry[], DirectoryError>>;
  check(id: string): Promise<Result<ProviderCheck, DirectoryError>>;
}

type HandlerInput = { readonly params: unknown; readonly body: unknown; readonly query: unknown; readonly signal?: AbortSignal };
/** What a handler may refuse with: the engine's errors, and a server behind the Core that failed (502). */
type RouteError = EngineError | { readonly kind: "bad_gateway"; readonly message: string };
type Handlers = { readonly [K in RouteId]: (input: HandlerInput) => Result<ResponseOf<K>, RouteError> | Promise<Result<ResponseOf<K>, RouteError>> };

const errorBody = (code: ErrorCode, message: string): ErrorResponse => ({ error: { code, message } });

const statusFor = (error: RouteError): { status: number; code: ErrorCode } => {
  switch (error.kind) {
    case "invalid_input":
      return { status: 400, code: "bad_request" };
    case "not_found":
      return { status: 404, code: "not_found" };
    case "conflict":
      return { status: 409, code: "conflict" };
    case "busy":
      return { status: 429, code: "too_many_requests" };
    case "unavailable":
    case "storage":
      return { status: 503, code: "unavailable" };
    case "locked":
      return { status: 423, code: "locked" };
    case "bad_gateway":
      return { status: 502, code: "bad_gateway" };
    default: {
      const _exhaustive: never = error;
      return { status: 500, code: "internal" };
    }
  }
};

/** Parse path params; a malformed id reads as "not found", like an unknown one. */
function withParams<S extends z.ZodType, T>(schema: S, params: unknown, what: string, run: (parsed: z.output<S>) => Result<T, EngineError>): Result<T, EngineError> {
  const parsed = schema.safeParse(params);
  if (!parsed.success) return { ok: false, error: { kind: "not_found", message: `No such ${what}` } };
  return run(parsed.data);
}

const mapValue = <T, U>(result: Result<T, EngineError>, map: (value: T) => U): Result<U, EngineError> =>
  result.ok ? { ok: true, value: map(result.value) } : result;

/** Parse path params for an async handler; a malformed id reads as "not found". */
async function withParamsAsync<S extends z.ZodType, T>(schema: S, params: unknown, what: string, run: (parsed: z.output<S>) => Promise<Result<T, EngineError>>): Promise<Result<T, EngineError>> {
  const parsed = schema.safeParse(params);
  if (!parsed.success) return { ok: false, error: { kind: "not_found", message: `No such ${what}` } };
  return run(parsed.data);
}

const fromKeychain = <T>(result: Result<T, KeychainError>): Result<T, EngineError> => {
  if (result.ok) return result;
  const { kind, message } = result.error;
  switch (kind) {
    case "locked":
      return { ok: false, error: { kind: "locked", message: `The system keychain is locked. Unlock it and try again. (${message})` } };
    case "unavailable":
      return { ok: false, error: { kind: "unavailable", message: `No system keychain is available, and Mermaide never stores credentials in plain text. (${message})` } };
    case "invalid":
      return { ok: false, error: { kind: "invalid_input", message } };
    case "other":
      return { ok: false, error: { kind: "unavailable", message: `The system keychain failed: ${message}` } };
    default: {
      const _exhaustive: never = kind;
      return _exhaustive;
    }
  }
};

function summarize(model: ResolvedModel) {
  const { price, capabilities } = model;
  return {
    id: model.id,
    provider: model.provider,
    layer: model.layer,
    ...(model.displayName === undefined ? {} : { displayName: model.displayName }),
    ...(model.contextWindow === undefined ? {} : { contextWindow: model.contextWindow }),
    ...(model.maxOutput === undefined ? {} : { maxOutput: model.maxOutput }),
    ...(model.status === undefined ? {} : { status: model.status }),
    ...(model.local === undefined ? {} : { local: model.local }),
    ...(price ? { price: { input: price.input, output: price.output, ...(price.cacheRead === undefined ? {} : { cacheRead: price.cacheRead }), ...(price.cacheWrite5m === undefined ? {} : { cacheWrite5m: price.cacheWrite5m }), ...(price.cacheWrite1h === undefined ? {} : { cacheWrite1h: price.cacheWrite1h }), ...(price.reasoning === undefined ? {} : { reasoning: price.reasoning }) } } : {}),
    hasSchedule: (model.schedule?.length ?? 0) > 0,
    hasCliffs: (model.cliffs?.length ?? 0) > 0,
    ...(capabilities ? { capabilities: { ...(capabilities.tools === undefined ? {} : { tools: capabilities.tools }), ...(capabilities.vision === undefined ? {} : { vision: capabilities.vision }), ...(capabilities.reasoning === undefined ? {} : { reasoning: capabilities.reasoning }) } } : {}),
  };
}

/** Read telemetry.db; a SQLite failure (busy past the timeout, I/O) is a 503, not a crash. */
function readUsage(telemetry: TelemetryStore, query: unknown, workspaceHash: string): Result<ResponseOf<"getUsage">, EngineError> {
  const parsed = UsageQuery.safeParse(query);
  if (!parsed.success) return { ok: false, error: { kind: "invalid_input", message: parsed.error.message } };
  try {
    const { rows, truncated } = telemetry.rollup(rollupFilter(parsed.data, workspaceHash));
    return { ok: true, value: { group: parsed.data.group, rows, truncated } };
  } catch (error) {
    return { ok: false, error: { kind: "storage", message: `Usage isn't readable right now: ${error instanceof Error ? error.message : String(error)}` } };
  }
}

const fromDirectory = <T>(result: Result<T, DirectoryError>): Result<T, EngineError> => {
  if (result.ok) return result;
  const { error } = result;
  return error.kind === "unknown_provider" ? { ok: false, error: { kind: "not_found", message: error.message } } : fromKeychain({ ok: false, error: error.error });
};

/** Each role's model now: the first in its chain whose provider has a usable credential. */
async function roleConfig(catalog: CatalogService, providers: ProviderDirectoryPort): Promise<Result<RoleConfig, EngineError>> {
  const listed = fromDirectory(await providers.list());
  if (!listed.ok) return listed;
  const usable = new Set(listed.value.filter((entry) => entry.credential !== "missing").map((entry) => entry.id));
  const configuration = catalog.roleConfiguration(), effective = configuration.settings.roles;
  const resolved = Object.fromEntries(Object.entries(effective).map(([role, chain]) => [role, chain.find((id) => usable.has(id.slice(0, id.indexOf("/"))) && catalog.catalog.model(id)) ?? null]));
  const workspaceOverrides = Object.values(configuration.sources).some((source) => source === "workspace");
  return { ok: true, value: { roles: configuration.userRoles, resolved, ...(workspaceOverrides ? { effective, sources: configuration.sources } : {}) } };
}

/** Run a telemetry read; a SQLite failure or an unavailable telemetry.db is a 503, not a crash. */
function fromTelemetry<T>(read: () => T): Result<T, EngineError> {
  try {
    return { ok: true, value: read() };
  } catch (error) {
    return { ok: false, error: { kind: "storage", message: `Usage isn't readable right now: ${error instanceof Error ? error.message : String(error)}` } };
  }
}

/** Read workspace files; an I/O failure (permissions, a vanished folder) is a 503, not a crash. */
function fromFiles<T>(read: () => Result<T, EngineError>): Result<T, EngineError> {
  try {
    return read();
  } catch (error) {
    return { ok: false, error: { kind: "unavailable", message: `The workspace's specs aren't readable right now: ${error instanceof Error ? error.message : String(error)}` } };
  }
}

/** Run a spec engine call; a Core without one, or a call that throws (I/O), is a 503. */
function withSpecs<T>(specs: SpecsPort | undefined, run: (specs: SpecsPort) => Result<T, EngineError>): Result<T, EngineError> {
  if (!specs) return { ok: false, error: { kind: "unavailable", message: "This Core runs without the spec engine." } };
  try {
    return run(specs);
  } catch (error) {
    return { ok: false, error: { kind: "unavailable", message: `The spec isn't readable right now: ${error instanceof Error ? error.message : String(error)}` } };
  }
}

/** A phase route: `:id` and `:phase` (a malformed one is 404), the `root` query, and the body. */
function specPhase<S extends z.ZodType, T>(
  specs: SpecsPort | undefined,
  input: HandlerInput,
  body: S,
  run: (specs: SpecsPort, target: SpecTarget, phase: SpecDocument, request: z.output<S>) => Result<T, EngineError>,
): Result<T, EngineError> {
  return withParams(SpecPhaseParams, input.params, "spec phase", ({ id, phase }) => {
    const query = SpecContentQuery.safeParse(input.query ?? {});
    if (!query.success) return { ok: false, error: { kind: "invalid_input", message: query.error.message } };
    const request = body.safeParse(input.body ?? {});
    if (!request.success) return { ok: false, error: { kind: "invalid_input", message: request.error.message } };
    return withSpecs(specs, (port) => run(port, { id, root: query.data.root }, phase, request.data));
  });
}

/** A task runner route: its params (a malformed one is 404), the `root` query, and the body; a Core without the runner, or a call that throws (I/O), is a 503. */
function specTasks<P extends z.ZodType, T>(
  tasks: TasksPort | undefined,
  input: HandlerInput,
  params: P,
  run: (port: TasksPort, parsed: z.output<P>, root: SpecTarget["root"], request: z.output<typeof RunSpecTasksRequest>) => Result<T, EngineError>,
): Result<T, EngineError> {
  return withParams(params, input.params, "spec task", (parsed) => {
    const query = SpecContentQuery.safeParse(input.query ?? {});
    if (!query.success) return { ok: false, error: { kind: "invalid_input", message: query.error.message } };
    const request = RunSpecTasksRequest.safeParse(input.body ?? {});
    if (!request.success) return { ok: false, error: { kind: "invalid_input", message: request.error.message } };
    if (!tasks) return { ok: false, error: { kind: "unavailable", message: "This Core runs without the spec task runner." } };
    try {
      return run(tasks, parsed, query.data.root, request.data);
    } catch (error) {
      return { ok: false, error: { kind: "unavailable", message: `The spec's tasks aren't available right now: ${error instanceof Error ? error.message : String(error)}` } };
    }
  });
}

/** A Bug Fix route: the spec params (404 when malformed), the `root` query, and the body; a Core without the runs, or a call that throws (I/O), is a 503. */
function bugfixRoute<T>(port: BugfixPort | undefined, input: HandlerInput, run: (port: BugfixPort, target: SpecTarget, request: z.output<typeof RunBugfixRequest>) => Result<T, EngineError>): Result<T, EngineError> {
  return withParams(SpecParams, input.params, "spec", ({ id }) => {
    const query = SpecContentQuery.safeParse(input.query ?? {});
    if (!query.success) return { ok: false, error: { kind: "invalid_input", message: query.error.message } };
    const request = RunBugfixRequest.safeParse(input.body ?? {});
    if (!request.success) return { ok: false, error: { kind: "invalid_input", message: request.error.message } };
    if (!port) return { ok: false, error: { kind: "unavailable", message: "This Core runs without the Bug Fix runs." } };
    try {
      return run(port, { id, root: query.data.root }, request.data);
    } catch (error) {
      return { ok: false, error: { kind: "unavailable", message: `The Bug Fix spec isn't available right now: ${error instanceof Error ? error.message : String(error)}` } };
    }
  });
}

/** A property-test route: the spec params (404 when malformed), the `root` query; a Core without offers, or a call that throws (I/O), is a 503. */
function propertyTests<T>(port: PropertyTestsPort | undefined, input: Pick<HandlerInput, "params" | "query">, run: (port: PropertyTestsPort, target: SpecTarget) => Result<T, EngineError>): Result<T, EngineError> {
  return withParams(SpecParams, input.params, "spec", ({ id }) => {
    const query = SpecContentQuery.safeParse(input.query ?? {});
    if (!query.success) return { ok: false, error: { kind: "invalid_input", message: query.error.message } };
    if (!port) return { ok: false, error: { kind: "unavailable", message: "This Core runs without property-test offers." } };
    try {
      return run(port, { id, root: query.data.root });
    } catch (error) {
      return { ok: false, error: { kind: "unavailable", message: `The spec's property-test offers aren't available right now: ${error instanceof Error ? error.message : String(error)}` } };
    }
  });
}

/** Compile the config; a Core without the compiler, or a compile that throws (I/O), is a 503. */
async function fromConfig<T>(config: ConfigPort | undefined, read: (config: ConfigPort) => Promise<T>): Promise<Result<T, EngineError>> {
  if (!config) return { ok: false, error: { kind: "unavailable", message: "This Core runs without the config compiler." } };
  try {
    return { ok: true, value: await read(config) };
  } catch (error) {
    return { ok: false, error: { kind: "unavailable", message: `The config isn't readable right now: ${error instanceof Error ? error.message : String(error)}` } };
  }
}

/** Run a connectors request; a refused one keeps its kind, a Core without connectors or an I/O failure is a 503. */
async function fromConnectors<T>(port: ConnectorsPort | undefined, run: (port: ConnectorsPort) => Promise<T>): Promise<Result<T, EngineError>> {
  if (!port) return { ok: false, error: { kind: "unavailable", message: "This Core runs without config connectors." } };
  try {
    return { ok: true, value: await run(port) };
  } catch (error) {
    const kind = typeof error === "object" && error !== null && "kind" in error ? error.kind : undefined;
    const message = error instanceof Error ? error.message : String(error);
    if (kind === "not_found" || kind === "invalid_input" || kind === "conflict") return { ok: false, error: { kind, message } };
    return { ok: false, error: { kind: "unavailable", message: `The connectors aren't available right now: ${message}` } };
  }
}

/** Run a Hooks view request; a refused one keeps its kind, a Core without it or a failure is a 503. */
async function fromHookAdmin<T>(port: HookAdminPort | undefined, run: (port: HookAdminPort) => Promise<T>): Promise<Result<T, EngineError>> {
  if (!port) return { ok: false, error: { kind: "unavailable", message: "This Core doesn't manage hooks." } };
  try {
    return { ok: true, value: await run(port) };
  } catch (error) {
    const kind = typeof error === "object" && error !== null && "kind" in error ? error.kind : undefined;
    const message = error instanceof Error ? error.message : String(error);
    if (kind === "not_found" || kind === "invalid_input" || kind === "conflict") return { ok: false, error: { kind, message } };
    return { ok: false, error: { kind: "unavailable", message: kind === "unavailable" ? message : `Hooks aren't available right now: ${message}` } };
  }
}

/** Run a project commands request; a refused one keeps its kind, a Core without it or an I/O failure is a 503. */
function fromProject<T>(port: ProjectPort | undefined, run: (port: ProjectPort) => T): Result<T, EngineError> {
  if (!port) return { ok: false, error: { kind: "unavailable", message: "This Core doesn't manage project commands." } };
  try {
    return { ok: true, value: run(port) };
  } catch (error) {
    const kind = typeof error === "object" && error !== null && "kind" in error ? error.kind : undefined;
    const message = error instanceof Error ? error.message : String(error);
    if (kind === "invalid_input" || kind === "conflict") return { ok: false, error: { kind, message } };
    return { ok: false, error: { kind: "unavailable", message: `Project commands aren't available right now: ${message}` } };
  }
}

/** Run an MCP request: unknown server 404, can't apply now 400, the server failed 502; a Core without MCP 503. */
async function fromMcp<T>(port: McpPort | undefined, run: (port: McpPort) => Promise<McpPortResult<T>>): Promise<Result<T, RouteError>> {
  if (!port) return { ok: false, error: { kind: "unavailable", message: "This Core runs without MCP servers." } };
  const result = await run(port);
  if (result.ok) return result;
  const { kind, message } = result.error;
  switch (kind) {
    case "not_found":
    case "invalid_input":
    case "conflict":
    case "storage":
      return { ok: false, error: { kind, message } };
    case "failed":
      return { ok: false, error: { kind: "bad_gateway", message } };
    default: {
      const _exhaustive: never = kind;
      return _exhaustive;
    }
  }
}

const withServer = <T>(port: McpPort | undefined, params: unknown, run: (port: McpPort, name: string) => Promise<McpPortResult<T>>): Promise<Result<T, RouteError>> => {
  const parsed = McpServerParams.safeParse(params);
  if (!parsed.success) return Promise.resolve({ ok: false, error: { kind: "not_found", message: "No such MCP server" } });
  return fromMcp(port, (mcp) => run(mcp, parsed.data.name));
};

const escapeHtml = (text: string): string => text.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);

/** The page the browser shows after an OAuth redirect: no code, token, state, or server error in it. */
function callbackPage(title: string, detail: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${escapeHtml(title)}</title><style>body{font:16px/1.5 system-ui,sans-serif;max-width:32rem;margin:4rem auto;padding:0 1rem}</style></head><body><main><h1>${escapeHtml(title)}</h1><p>${escapeHtml(detail)}</p></main></body></html>`;
}

/** The callback's query: only these fields are read, and each is bounded. */
function callbackQuery(query: unknown): { readonly state: string | undefined; readonly code: string | undefined; readonly error: string | undefined } {
  const bounded = (value: unknown, max: number): string | undefined => (typeof value === "string" && value.length > 0 && value.length <= max ? value : undefined);
  if (typeof query !== "object" || query === null) return { state: undefined, code: undefined, error: undefined };
  return { state: bounded("state" in query ? query.state : undefined, 512), code: bounded("code" in query ? query.code : undefined, 4096), error: bounded("error" in query ? query.error : undefined, 256) };
}

const sandboxStatus = (sandbox: NonNullable<ServerOptions["sandbox"]>): SandboxStatus => {
  const status = sandbox.status();
  return { ...status, layers: [...status.layers] };
};
async function withFeature<S, T>(service: S | undefined, run: (value: S) => Promise<T>): Promise<Result<T, EngineError>> {
  if (!service) return { ok: false, error: { kind: "unavailable", message: "This Core does not provide the requested feature." } };
  try { return { ok: true, value: await run(service) }; }
  catch (error) {
    const kind = typeof error === "object" && error !== null && "kind" in error ? error.kind : undefined;
    return { ok: false, error: { kind: kind === "not_found" || kind === "invalid_input" || kind === "conflict" ? kind : "unavailable", message: error instanceof Error ? error.message : "The operation failed." } };
  }
}

async function withSkills<T>(options: ServerOptions, run: (skills: SkillsPort) => Promise<T>): Promise<Result<T, EngineError>> {
  if (!options.skills) return { ok: false, error: { kind: "unavailable", message: "Reviewed skill updates are unavailable in this Core." } };
  try { return { ok: true, value: await run(options.skills) }; }
  catch (error) {
    const kind = typeof error === "object" && error !== null && "kind" in error ? error.kind : undefined;
    return { ok: false, error: { kind: kind === "not_found" || kind === "invalid_input" || kind === "conflict" ? kind : "unavailable", message: error instanceof Error ? error.message : "The reviewed skill operation failed." } };
  }
}

function handlersFor(options: ServerOptions, closing: AbortSignal): Handlers {
  const autoSend = autoSendActions(options.engine, options.decisionAdvisor, closing, options.autoSendLocalOnly, options.redactDecisionText);
  const { engine, version, status, secrets, catalog, telemetry, providers } = options;
  /** Review and rewind need checkpoints; a Core without them answers 503. */
  const withChanges = <T>(run: (changes: NonNullable<Engine["changes"]>) => Promise<Result<T, EngineError>>): Promise<Result<T, EngineError>> =>
    engine.changes ? run(engine.changes) : Promise.resolve({ ok: false, error: { kind: "unavailable", message: "This Core runs without checkpoints, so changes can't be reviewed or restored." } });
  return {
    getCompanion: () => withFeature(options.companion, async port => port.status()),
    revokeCompanion: ({ body }) => { const parsed = CompanionRevokeRequest.safeParse(body); return parsed.success ? withFeature(options.companion, port => port.revoke(parsed.data.routeId)) : { ok: false, error: { kind: "invalid_input", message: "Invalid pairing revocation." } }; },
    pairCompanion: ({ body }) => {
      const parsed = CompanionPairRequest.safeParse(body);
      return parsed.success ? withFeature(options.companion, async port => ({ offer: await port.pair(parsed.data.relayUrl) })) : { ok: false, error: { kind: "invalid_input", message: "Invalid pairing request." } };
    },
    confirmCompanion: ({ body }) => {
      const parsed = CompanionConfirmRequest.safeParse(body);
      return parsed.success ? withFeature(options.companion, port => port.confirm(parsed.data)) : { ok: false, error: { kind: "invalid_input", message: "Invalid device confirmation." } };
    },
    handoffCompanion: ({ body }) => {
      const parsed = CompanionHandoffRequest.safeParse(body);
      return parsed.success ? withFeature(options.companion, port => port.handoff(parsed.data.sessionId)) : { ok: false, error: { kind: "invalid_input", message: "Invalid session handoff." } };
    },
    getOpenVsxMetadata: ({ params, query }) => withParamsAsync(OpenVsxParams, params, "registry namespace", async ({ namespace }) => {
      const parsed = OpenVsxQuery.safeParse(query);
      if (!parsed.success) return { ok: false, error: { kind: "invalid_input", message: "Unsupported Open VSX metadata query." } };
      if (!options.openVsxMetadata) return { ok: false, error: { kind: "unavailable", message: "Registry metadata is not configured." } };
      try { return { ok: true, value: await options.openVsxMetadata(namespace, parsed.data.extension) }; }
      catch { return { ok: false, error: { kind: "unavailable", message: "Open VSX metadata is unavailable or blocked by network policy." } }; }
    }),
    listCommands: () => options.commands ? { ok: true, value: { commands: [...options.commands.list()] } } : { ok: false, error: { kind: "unavailable", message: "The command registry is not configured." } },
    executeGlobalCommand: ({ body }) => {
      const parsed = CommandRequest.safeParse(body);
      if (!parsed.success) return { ok: false, error: { kind: "invalid_input", message: parsed.error.message } };
      const { sessionId, ...invocation } = parsed.data;
      return options.commands ? options.commands.execute(sessionId ?? null, invocation) : { ok: false, error: { kind: "unavailable", message: "The command registry is not configured." } };
    },
    executeCommand: ({ params, body }) => withParamsAsync(SessionParams, params, "session", async ({ id }) => {
      const parsed = CommandInvocation.safeParse(body);
      if (!parsed.success) return { ok: false, error: { kind: "invalid_input", message: parsed.error.message } };
      return options.commands ? options.commands.execute(id, parsed.data) : { ok: false, error: { kind: "unavailable", message: "The command registry is not configured." } };
    }),
    generateCommitMessage: ({ body }) => {
      const parsed = GenerateCommitMessage.safeParse(body);
      return parsed.success ? withFeature(options.editor, (editor) => editor.generate(parsed.data)) : { ok: false, error: { kind: "invalid_input", message: parsed.error.message } };
    },
    listProcesses: () => withFeature(options.processes, async (processes) => ({ processes: [...await processes.list()] })),
    getProcessOutput: ({ params }) => withParamsAsync(ProcessParams, params, "process", ({ id }) => withFeature(options.processes, async (processes) => processes.output(id))),
    stopProcess: ({ params }) => withParamsAsync(ProcessParams, params, "process", ({ id }) => withFeature(options.processes, (processes) => processes.stop(id))),
    keepProcess: ({ params, body }) => withParamsAsync(ProcessParams, params, "process", ({ id }) => {
      const parsed = KeepProcess.safeParse(body);
      return parsed.success ? withFeature(options.processes, async (processes) => processes.setKeep(id, parsed.data.keep)) : Promise.resolve({ ok: false, error: { kind: "invalid_input", message: parsed.error.message } });
    }),
    endSession: ({ params }) => withParamsAsync(SessionParams, params, "session", async ({ id }) => {
      const session = engine.getSession(id); if (!session.ok) return session;
      return withFeature(options.endSession, async (end) => { await end(id); return { sessionId: id }; });
    }),
    listSkills: () => withSkills(options, (skills) => skills.inventory()),
    listWorktrees: () => withWorktrees(options.worktrees, port => port.inventory()),
    listExternalAgents: () => withWorktrees(options.externalAgents, port => port.inventory()),
    putExternalAgentSettings: ({ body }) => { const value = ExternalSettings.safeParse(body); return value.success ? withWorktrees(options.externalAgents, port => port.settings(value.data)) : Promise.resolve({ ok: false as const, error: { kind: "invalid_input" as const, message: "Invalid external registry settings." } }); },
    addExternalAgent: ({ body }) => { const value = ExternalCommand.safeParse(body); return value.success ? withWorktrees(options.externalAgents, port => port.add(value.data)) : Promise.resolve({ ok: false as const, error: { kind: "invalid_input" as const, message: "Invalid external agent command." } }); },
    installExternalAgent: ({ params, body }) => withParamsAsync(ExternalParams, params, "external agent", ({ id }) => { const value = ExternalInstallRequest.safeParse(body); return value.success ? withWorktrees(options.externalAgents, port => port.install(id, value.data)) : Promise.resolve({ ok: false as const, error: { kind: "invalid_input" as const, message: "Inspect and select the exact external agent source." } }); }),
    getCrew:()=>withFeature(options.crew,async port=>port.status()),
    getCrewSettings:()=>withFeature(options.crew,async port=>port.settings()),
    putCrewSettings:({body})=>withFeature(options.crew,async port=>port.configure(PutCrewSettings.parse(body))),
    refreshCrew:()=>withFeature(options.crew,async port=>{await port.refresh();return port.status();}),
    dispatchCrew:({body})=>withFeature(options.crew,port=>port.dispatch(CrewDispatch.parse(body))),
    getCrewDashboard:()=>withFeature(options.crew,async port=>port.link()),
    getCrewCardLink:({params})=>withFeature(options.crew,async port=>port.link(CrewCardParams.parse(params).id)),
    getBoard: () => withWorktrees(options.board, port => port.snapshot()),
    listResearchSources: ({ params }) => withParamsAsync(SessionParams, params, "research session", ({ id }) => withWorktrees(options.research, async store => ({ sources: store.list(id) }))),
    listArtifacts: ({ params }) => withParamsAsync(SessionParams, params, "artifact session", ({ id }) => withWorktrees(options.artifacts, async store => ({ artifacts: store.list(id) }))),
    getArtifact: ({ params }) => withParamsAsync(ArtifactParams, params, "artifact", ({ id, artifact }) => withWorktrees(options.artifacts, async store => { const value = store.get(id, artifact); if (!value) throw Object.assign(new Error("No such artifact in this session."), { code: "not_found" }); return value; })),
    saveArtifact: ({ params, body }) => withParamsAsync(SessionParams, params, "artifact session", ({ id }) => {
      const parsed = SaveArtifact.safeParse(body); if (!parsed.success) return Promise.resolve({ ok: false, error: { kind: "invalid_input", message: parsed.error.message } });
      return withWorktrees(options.artifacts, async store => { const artifact = store.save(id, parsed.data); options.engine.events.emit({ type: "session.artifacts", data: { sessionId: id } }); return { artifact }; });
    }),
    getBoardInput: ({ params, query }) => withParamsAsync(SpecParams, params, "board spec", ({ id }) => {
      const parsed = BoardInputQuery.safeParse(query);
      return parsed.success ? withWorktrees(options.boardSource, async source => ({ inputHash: await source.capture({ spec: id, ...parsed.data }) })) : Promise.resolve({ ok: false, error: { kind: "invalid_input", message: parsed.error.message } });
    }),
    queueBoardTasks: ({ body }) => {
      const parsed = BoardQueueRequest.safeParse(body);
      return parsed.success ? withWorktrees(options.board, port => port.queue(parsed.data)) : { ok: false, error: { kind: "invalid_input", message: parsed.error.message } };
    },
    stopBoardTask: ({ params, body }) => withParamsAsync(BoardParams, params, "board task", ({ id }) => {
      const parsed = BoardStopRequest.safeParse(body);
      return parsed.success ? withWorktrees(options.board, port => port.stop(id, parsed.data.operationKey)) : Promise.resolve({ ok: false, error: { kind: "invalid_input", message: parsed.error.message } });
    }),
    prepareWorktree: ({ body }) => {
      const parsed = WorktreePrepareRequest.safeParse(body);
      return parsed.success ? withWorktrees(options.worktrees, async port => ({ task: await port.prepare(parsed.data) })) : { ok: false, error: { kind: "invalid_input", message: parsed.error.message } };
    },
    putWorktreeSettings: ({ body }) => {
      const parsed = WorktreeSettings.safeParse(body);
      return parsed.success ? withWorktrees(options.worktrees, port => port.configure(parsed.data)) : { ok: false, error: { kind: "invalid_input", message: parsed.error.message } };
    },
    completeWorktree: ({ params }) => withParamsAsync(WorktreeTaskParams, params, "worktree", ({ id }) => withWorktrees(options.worktrees, async port => ({ task: await port.complete(id) }))),
    getWorktreeReview: ({ params }) => withParamsAsync(WorktreeTaskParams, params, "worktree", ({ id }) => withWorktrees(options.worktrees, port => port.review(id))),
    mergeWorktree: ({ params, body }) => withParamsAsync(WorktreeTaskParams, params, "worktree", ({ id }) => {
      const parsed = WorktreeMergeRequest.safeParse(body);
      return parsed.success ? withWorktrees(options.worktrees, port => port.merge(id, parsed.data)) : Promise.resolve({ ok: false, error: { kind: "invalid_input", message: parsed.error.message } });
    }),
    removeWorktree: ({ params, body }) => withParamsAsync(WorktreeTaskParams, params, "worktree", ({ id }) => {
      const parsed = WorktreeRemoveRequest.safeParse(body);
      return parsed.success ? withWorktrees(options.worktrees, port => port.remove(id, parsed.data)) : Promise.resolve({ ok: false, error: { kind: "invalid_input", message: parsed.error.message } });
    }),
    prepareSkillUpdate: ({ body }) => {
      const parsed = PrepareSkillUpdate.safeParse(body);
      return parsed.success ? withSkills(options, (skills) => skills.prepare(parsed.data)) : { ok: false, error: { kind: "invalid_input", message: parsed.error.message } };
    },
    getSkillUpdatePlan: ({ params }) => withParamsAsync(SkillPlanParams, params, "skill plan", ({ id }) => withSkills(options, async (skills) => skills.plan(id))),
    applySkillUpdate: ({ params, body }) => withParamsAsync(SkillPlanParams, params, "skill plan", ({ id }) => {
      const parsed = ApplySkillUpdate.safeParse(body);
      return parsed.success ? withSkills(options, (skills) => skills.apply(id, parsed.data)) : Promise.resolve({ ok: false, error: { kind: "invalid_input", message: parsed.error.message } });
    }),
    getStorage: () => getStorage(options.storage),
    putRetention: ({ body }) => putRetention(options.storage, body),
    putDataMaintenance: async ({ body }) => {
      const active = DataMaintenance.parse(body).active;
      const result = engine.turns.setDataMaintenance(active);
      if (result.ok) await options.companion?.maintenance?.(active);
      return result;
    },
    getDecisionSettings: () => getDecisionSettings(options.decisions, status.workspaceHash),
    putDecisionSettings: ({ body }) => putDecisionSettings(options.decisions, status.workspaceHash, body),
    getDecisions: ({ query }) => getDecisions(options.decisions, status.workspaceHash, query),
    getDecisionMetrics: () => getDecisionMetrics(options.decisions, status.workspaceHash),
    postDecisionFeedback: ({ params, body }) => postDecisionFeedback(options.decisions, status.workspaceHash, params, body),
    planGitWorkflow: ({body}) => useGitWorkflow(options.gitWorkflow,status.workspaceHash,p=>p.plan(PlanGitWorkflow.parse(body))),
    applyGitWorkflow: ({body}) => useGitWorkflow(options.gitWorkflow,status.workspaceHash,p=>p.apply(ApplyGitWorkflow.parse(body))),
    runGitHook: ({body}) => useGitWorkflow(options.gitWorkflow,status.workspaceHash,p=>p.hook(RunGitHook.parse(body))),
    listCodeReviews: ({query}) => useCodeReview(options.codeReviews,status.workspaceHash,p=>p.list(CodeReviewQuery.parse(query).session)),
    startCodeReview: ({body}) => useCodeReview(options.codeReviews,status.workspaceHash,p=>p.start(StartCodeReview.parse(body))),
    getCodeReviewSettings: () => useCodeReview(options.codeReviews,status.workspaceHash,p=>p.settings()),
    putCodeReviewSettings: ({body}) => useCodeReview(options.codeReviews,status.workspaceHash,p=>p.configure(PutCodeReviewSettings.parse(body))),
    getCodeReview: ({params}) => useCodeReview(options.codeReviews,status.workspaceHash,p=>p.get(CodeReviewParams.parse(params).id)),
    stopCodeReview: ({params,body}) => useCodeReview<CodeReviewRun|CodeReviewCancelled>(options.codeReviews,status.workspaceHash,p=>{const request=CodeReviewStop.or(CodeReviewCancelOperation).parse(body),id=CodeReviewParams.parse(params).id;return "operationKey" in request?p.cancelOperation(id,request.operationKey):p.stop(id,request.expectedRevision);}),
    getCodeReviewSource: ({params,query}) => useCodeReview(options.codeReviews,status.workspaceHash,p=>{const q=CodeReviewSourceQuery.parse(query);return p.source(CodeReviewParams.parse(params).id,q.path,q.side);}),
    listMarketplace: ({ query }) => withFeature(options.marketplace, port => port.list(MarketplaceQuery.parse(query))),
    refreshMarketplace: () => withFeature(options.marketplace, async port => { await port.refresh(); return port.list({}); }),
    prepareMarketplace: ({ body }) => withFeature(options.marketplace, port => port.prepare(PrepareMarketplace.parse(body))),
    applyMarketplace: ({ body }) => withFeature(options.marketplace, port => port.apply(ApplyMarketplace.parse(body))),
    reportMarketplace: ({ body }) => withFeature(options.marketplace, async port => port.report(MarketplaceReportRequest.parse(body))),
    getMarketplaceItem: ({ query }) => withFeature(options.marketplace, async port => { const input = MarketplaceEditorQuery.parse(query); return input.id.startsWith("editor:") ? port.editor(input.id, input.version) : port.item(input.id, input.version); }),
    inspectMarketplaceEditor: ({ query }) => withFeature(options.marketplace, port => { const input = MarketplaceEditorQuery.parse(query); return port.editor(input.id, input.version); }),
    getMarketplaceContributions: () => withFeature(options.marketplace, async port => port.contributions?.() ?? { themes: [] }),
    getBillingConfiguration: () => useBilling(options.billing,status.workspaceHash,p=>p.configuration()),
    putBillingConfiguration: ({body}) => useBilling(options.billing,status.workspaceHash,p=>p.configure(PutBillingConfiguration.parse(body))),
    getBillingAccounts: () => useBilling(options.billing,status.workspaceHash,p=>p.report()),
    refreshBillingBalance: ({body}) => useBilling(options.billing,status.workspaceHash,p=>{ const v=RefreshBalance.parse(body); return p.refresh(v.provider,v.expectedRevision); }),
    previewBillingImport: ({body}) => useBilling(options.billing,status.workspaceHash,p=>p.preview(BillingSource.parse(body))),
    confirmBillingImport: ({body}) => useBilling(options.billing,status.workspaceHash,p=>{ const v=ConfirmBillingImport.parse(body); return p.confirm(v.source,v.approvalHash); }),
    listBillingImports: () => useBilling(options.billing,status.workspaceHash,p=>p.imports()),
    exportOtlpMetrics: ({body}) => useBilling(options.billing,status.workspaceHash,p=>p.exportNow(OtlpExportRequest.parse(body).expectedRevision)),
    finishCiRun: ({ body }) => options.finishCiRun ? options.finishCiRun(FinishCiRun.parse(body).id) : err({ kind: "unavailable", message: "This Core is not a CLI invocation." }),
    getBudgets: () => listBudgets(options.budgets, status.workspaceHash),
    putBudget: ({ body }) => putBudget(options.budgets, status.workspaceHash, engine, body),
    getUsage: ({ query }) => readUsage(telemetry, query, status.workspaceHash),
    getCacheHealth: ({ query }) => {
      const parsed = CacheHealthQuery.safeParse(query);
      if (!parsed.success) return { ok: false, error: { kind: "invalid_input", message: parsed.error.message } };
      return fromTelemetry(() => ({ session: parsed.data.session, ...cacheHealth(telemetry.recentCalls(parsed.data.session, CACHE_WINDOW_CALLS)) }));
    },
    exportUsage: ({ query }) => {
      const parsed = UsageExportQuery.safeParse(query);
      if (!parsed.success) return { ok: false, error: { kind: "invalid_input", message: parsed.error.message } };
      const { from, to, session, scope, limit } = parsed.data;
      return fromTelemetry(() => {
        const exported = telemetry.exportCsv({
          limit,
          ...(from === undefined ? {} : { fromMs: Date.parse(from) }),
          ...(to === undefined ? {} : { toMs: Date.parse(to) }),
          ...(session === undefined ? {} : { sessionId: session }),
          ...(scope === "workspace" ? { workspaceHash: status.workspaceHash } : {}),
        });
        const day = (iso: string | undefined) => (iso ?? new Date().toISOString()).slice(0, 10);
        return { filename: `mermaide-usage-${from ? `${day(from)}-to-` : ""}${day(to)}.csv`, ...exported };
      });
    },
    recommendLocalModels: ({ body }) => { const input = LocalModelRequest.safeParse(body); return !input.success ? err({ kind: "invalid_input", message: "Invalid local-model assumptions." }) : options.localModels ? options.localModels.recommend(input.data) : err({ kind: "unavailable", message: "Local-model inspection is unavailable." }); },
    benchmarkLocalModel: ({ body }) => { const input = LocalBenchmarkRequest.safeParse(body); return !input.success ? err({ kind: "invalid_input", message: "Local calibration requires explicit consent and a current source." }) : options.localModels ? options.localModels.benchmark(input.data) : err({ kind: "unavailable", message: "Local calibration is unavailable." }); },
    getMemorySource:({params,query})=>withParamsAsync(SessionParams,params,"memory source",({id})=>withFeature(options.memory,async port=>port.sourceInfo(id,z.object({turnId:MemorySourceTurnId.optional()}).parse(query).turnId))),
    recordMemoryOutcome:({body})=>withFeature(options.memory,port=>port.outcome(MemoryOutcomeRequest.parse(body))),
    listMemory:()=>withFeature(options.memory,async port=>port.list()),
    putMemorySettings:({body})=>withFeature(options.memory,async port=>port.configure(MemorySettings.parse(body))),
    proposeMemory:({body})=>withFeature(options.memory,async port=>port.propose(MemoryDraft.parse(body))),
    draftMemory:({body})=>withFeature(options.memory,port=>port.draft(DraftMemory.parse(body))),
    editMemory:({params,body})=>withFeature(options.memory,async port=>port.edit(MemoryParams.parse(params).id,EditMemory.parse(body))),
    reviewMemory:({params,body})=>withFeature(options.memory,async port=>port.review(MemoryParams.parse(params).id,ReviewMemory.parse(body))),
    removeMemory:({params,body})=>withFeature(options.memory,async port=>port.remove(MemoryParams.parse(params).id,RemoveMemory.parse(body))),
    listMonitors: () => withFeature(options.monitors,async port=>port.list()),
    createMonitor: ({body}) => withFeature(options.monitors,async port=>port.create(MonitorDefinition.parse(body))),
    removeMonitor: ({params,body}) => withFeature(options.monitors,async port=>port.remove(MonitorParams.parse(params).id,MonitorRevision.parse(body))),
    controlMonitor: ({params,body}) => withFeature(options.monitors,async port=>port.control(MonitorParams.parse(params).id,MonitorControl.parse(body))),
    listJobs: () => options.jobs ? ok(options.jobs.list()) : err({kind:"unavailable",message:"Durable work is unavailable."}),
    putJobControl: ({body}) => options.jobs ? ok(options.jobs.control(PutJobControl.parse(body).paused)) : err({kind:"unavailable",message:"Durable work is unavailable."}),
    cancelJob: ({params}) => options.jobs ? ok(options.jobs.cancel(JobParams.parse(params).id)) : err({kind:"unavailable",message:"Durable work is unavailable."}),
    getAudit: ({query}) => withFeature(options.audit, async port=>port.page(AuditQuery.parse(query))),
    getDoctor: () => options.doctor ? options.doctor.report() : err({ kind: "unavailable", message: "Doctor is unavailable on this Core." }),
    prepareSupport: () => options.doctor ? options.doctor.prepare() : err({ kind: "unavailable", message: "Support collection is unavailable on this Core." }),
    downloadSupport: ({ params, body }) => withParamsAsync(SupportParams, params, "support preview", async ({ id }) => {
      const input = SupportConfirmation.safeParse(body);
      if (!input.success) return err({ kind: "invalid_input", message: "Review the exact support preview before saving." });
      return options.doctor ? options.doctor.download(id, input.data.digest) : err({ kind: "unavailable", message: "Support collection is unavailable on this Core." });
    }),
    listProviders: async () => mapValue(fromDirectory(await providers.list()), (list) => ({ providers: list })),
    checkProvider: ({ params }) => withParamsAsync(ProviderParams, params, "provider", async ({ id }) => fromDirectory(await providers.check(id))),
    listPresets: () => ({ ok: true, value: { presets: [...catalog.presets] } }),
    getRouting: () => withWorktrees(options.routing, port => port.get()),
    putRouting: ({ body }) => { const value = PutRouting.safeParse(body); return value.success ? withWorktrees(options.routing, port => port.put(value.data)) : Promise.resolve({ ok: false as const, error: { kind: "invalid_input" as const, message: "Invalid routing settings." } }); },
    getRoles: () => roleConfig(catalog, providers),
    putRoles: async ({ body }) => {
      const parsed = PutRolesRequest.safeParse(body);
      if (!parsed.success) return { ok: false, error: { kind: "invalid_input", message: parsed.error.message } };
      let roles = "roles" in parsed.data ? parsed.data.roles : undefined;
      if ("preset" in parsed.data) {
        const { preset } = parsed.data;
        roles = catalog.presets.find((candidate) => candidate.id === preset)?.roles;
        if (!roles) return { ok: false, error: { kind: "not_found", message: `No preset named ${preset}` } };
      }
      let written: ReturnType<CatalogService["setRoles"]>;
      try { written = options.modelSettingsWrite ? options.modelSettingsWrite(() => catalog.setRoles(roles ?? {})) : catalog.setRoles(roles ?? {}); }
      catch { return { ok: false, error: { kind: "conflict", message: "Model settings are busy; reload before retrying." } }; }
      if (!written.ok) return { ok: false, error: { kind: "invalid_input", message: written.message } };
      return roleConfig(catalog, providers);
    },
    listCatalogModels: () => ({ ok: true, value: { layers: [...catalog.catalog.layers], models: catalog.catalog.models().map(summarize) } }),
    refreshCatalog: async () => {
      const user = catalog.reloadUser();
      if (!user.ok) return { ok: false, error: { kind: "invalid_input", message: user.message } };
      const result = await catalog.refresh(true);
      return { ok: true, value: { status: result.status, reason: result.status === "updated" ? null : result.reason, priceChanges: result.changes.length } };
    },
    listSecrets: async () => mapValue(fromKeychain(await secrets.names()), (names) => ({ names })),
    putSecret: ({ params, body }) =>
      withParamsAsync(SecretParams, params, "secret", async ({ name }) => {
        const parsed = PutSecretRequest.safeParse(body);
        if (!parsed.success) return { ok: false, error: { kind: "invalid_input", message: "body: value must be 1 to 16384 characters" } };
        options.crew?.credentialChanged(name);
        try { return mapValue(fromKeychain(await secrets.set(name, parsed.data.value)), () => ({ name })); } finally { options.crew?.credentialChanged(name); }
      }),
    deleteSecret: ({ params }) =>
      withParamsAsync(SecretParams, params, "secret", async ({ name }) => { options.crew?.credentialChanged(name); try { return mapValue(fromKeychain(await secrets.delete(name)), (existed) => ({ name, existed })); } finally { options.crew?.credentialChanged(name); } }),
    coreStatus: () => ({ ok: true, value: { ...status, version, protocol: PROTOCOL_VERSION } }),
    getSandboxStatus: () => (options.sandbox ? { ok: true, value: sandboxStatus(options.sandbox) } : { ok: false, error: { kind: "unavailable", message: "This Core runs without a sandbox service." } }),
    getEffectiveConfig: () => fromConfig(options.config, (config) => config.effective()),
    getUnmappedConfig: () => fromConfig(options.config, (config) => config.unmapped()),
    listConnectors: () => fromConnectors(options.connectors, (port) => port.list()),
    putConnectorMode: ({ params, body }) =>
      withParamsAsync(ConnectorParams, params, "connector", ({ id }) => {
        const parsed = PutConnectorModeRequest.safeParse(body);
        if (!parsed.success) return Promise.resolve({ ok: false, error: { kind: "invalid_input", message: parsed.error.message } });
        return fromConnectors(options.connectors, (port) => port.setMode(id, parsed.data.mode));
      }),
    importConnector: ({ params }) => withParamsAsync(ConnectorParams, params, "connector", ({ id }) => fromConnectors(options.connectors, (port) => port.importOnce(id))),
    listConnectorConflicts: () => fromConnectors(options.connectors, (port) => port.conflicts()),
    resolveConnectorConflict: ({ body }) => {
      const parsed = ResolveConflictRequest.safeParse(body);
      if (!parsed.success) return { ok: false, error: { kind: "invalid_input", message: parsed.error.message } };
      return fromConnectors(options.connectors, (port) => port.resolve(parsed.data));
    },
    startProjectSetup: async ({ body }) => {
      const setup = options.setup;
      if (!setup) return { ok: false, error: { kind: "unavailable", message: "This Core can't set up the project: it runs without the config compiler." } };
      let targets: readonly ProjectSetupTarget[];
      try {
        targets = await setup.targets();
      } catch (error) {
        return { ok: false, error: { kind: "unavailable", message: `The project's config isn't readable right now: ${error instanceof Error ? error.message : String(error)}` } };
      }
      return engine.startProjectSetup({ root: setup.root, targets, request: body });
    },
    getTodos: ({ params }) => withParams(SessionParams, params, "session", ({ id }) => engine.getTodos(id)),
    getSessionGoal: ({ params }) => withParams(SessionParams, params, "session", ({ id }) => {
      const session = engine.getSession(id);
      if (!session.ok) return session;
      return options.goalStatus ? { ok: true, value: { goal: options.goalStatus(id) } } : { ok: false, error: { kind: "unavailable", message: "Goal status is unavailable." } };
    }),
    getPromptContext: ({ params }) => withParams(SessionParams, params, "session", ({ id }) => engine.getPromptContext(id)),
    checkExclusion: ({ body }) => {
      const parsed = ExclusionCheckRequest.safeParse(body);
      if (!parsed.success) return { ok: false, error: { kind: "invalid_input", message: parsed.error.message } };
      const exclusion = options.exclusion;
      if (!exclusion) return { ok: false, error: { kind: "unavailable", message: "This Core doesn't check file exclusion." } };
      const results = parsed.data.paths.map((file) => {
        const absolute = path.resolve(exclusion.workspace, file);
        const verdict = exclusion.excluded(absolute);
        return { path: file, excluded: verdict.excluded ? verdict.reason : null, ignored: verdict.excluded || exclusion.ignored(absolute) };
      });
      return { ok: true, value: { results } };
    },
    putDiagnostics: ({ body }) => {
      const parsed = PutDiagnosticsRequest.safeParse(body);
      if (!parsed.success) return { ok: false, error: { kind: "invalid_input", message: parsed.error.message } };
      if (!options.diagnostics) return { ok: false, error: { kind: "unavailable", message: "This Core doesn't take diagnostics from the IDE." } };
      return { ok: true, value: options.diagnostics.putFromIde({ files: parsed.data.files, replace: parsed.data.replace }) };
    },
    postHookEvents: ({ body }) => {
      const parsed = PostHookEventsRequest.safeParse(body);
      if (!parsed.success) return { ok: false, error: { kind: "invalid_input", message: parsed.error.message } };
      if (!options.hooks) return { ok: false, error: { kind: "unavailable", message: "This Core doesn't run hooks." } };
      return { ok: true, value: options.hooks.acceptFileEvents(parsed.data.events) };
    },
    listHooks: () => fromHookAdmin(options.hookAdmin, (port) => port.list()),
    changeHooks: ({ body }) => {
      const parsed = HookChangeRequest.safeParse(body);
      if (!parsed.success) return { ok: false, error: { kind: "invalid_input", message: parsed.error.message } };
      return fromHookAdmin(options.hookAdmin, (port) => port.change(parsed.data));
    },
    draftHook: ({ body }) => {
      const parsed = HookDraftRequest.safeParse(body);
      if (!parsed.success) return { ok: false, error: { kind: "invalid_input", message: parsed.error.message } };
      return fromHookAdmin(options.hookAdmin, (port) => port.draft(parsed.data));
    },
    runHook: ({ body }) => {
      const parsed = HookRunRequest.safeParse(body);
      if (!parsed.success) return { ok: false, error: { kind: "invalid_input", message: parsed.error.message } };
      return fromHookAdmin(options.hookAdmin, (port) => port.run(parsed.data));
    },
    listMcpServers: () => (options.mcp ? { ok: true, value: options.mcp.list() } : { ok: false, error: { kind: "unavailable", message: "This Core runs without MCP servers." } }),
    enableMcpServer: ({ params }) => withServer(options.mcp, params, (mcp, name) => mcp.enable(name)),
    disableMcpServer: ({ params }) => withServer(options.mcp, params, (mcp, name) => mcp.disable(name)),
    reconnectMcpServer: ({ params }) => withServer(options.mcp, params, (mcp, name) => mcp.reconnect(name)),
    signInMcpServer: ({ params }) => withServer(options.mcp, params, (mcp, name) => mcp.signIn(name)),
    getMcpMeter: ({ query }) => {
      if (!options.mcp) return { ok: false, error: { kind: "unavailable", message: "This Core runs without MCP servers." } };
      const parsed = McpMeterQuery.safeParse(query ?? {});
      if (!parsed.success) return { ok: false, error: { kind: "invalid_input", message: parsed.error.message } };
      return { ok: true, value: options.mcp.meter(parsed.data) };
    },
    listMcpStarters: () => (options.mcp ? { ok: true, value: options.mcp.starters() } : { ok: false, error: { kind: "unavailable", message: "This Core runs without MCP servers." } }),
    installMcpStarter: ({ body }) => {
      const parsed = McpStarterInstallRequest.safeParse(body);
      if (!parsed.success) return { ok: false, error: { kind: "invalid_input", message: parsed.error.message } };
      return fromMcp(options.mcp, (mcp) => mcp.installStarter(parsed.data));
    },
    getEgressLog: ({ query }) => {
      const parsed = EgressLogQuery.safeParse(query ?? {});
      if (!parsed.success) return { ok: false, error: { kind: "invalid_input", message: parsed.error.message } };
      if (!options.privacy) return { ok: false, error: { kind: "unavailable", message: "This Core has no egress audit log." } };
      try {
        return { ok: true, value: options.privacy.log(parsed.data) };
      } catch (error) {
        return { ok: false, error: { kind: "storage", message: `The egress audit log isn't readable right now: ${error instanceof Error ? error.message : String(error)}` } };
      }
    },
    getNetworkMode: () => (options.privacy ? { ok: true, value: options.privacy.mode() } : { ok: false, error: { kind: "unavailable", message: "This Core has no egress service." } }),
    putNetworkMode: ({ body }) => {
      const parsed = PutNetworkModeRequest.safeParse(body);
      if (!parsed.success) return { ok: false, error: { kind: "invalid_input", message: parsed.error.message } };
      if (!options.privacy) return { ok: false, error: { kind: "unavailable", message: "This Core has no egress service." } };
      return { ok: true, value: options.privacy.setMode(parsed.data) };
    },
    health: () => ({ ok: true, value: { healthy: true, version, protocol: PROTOCOL_VERSION } }),
    listSessions: () => ({ ok: true, value: { sessions: engine.listSessions() } }),
    createSession: ({ body }) => engine.createSession(body),
    getSession: ({ params }) => withParams(SessionParams, params, "session", ({ id }) => engine.getSession(id)),
    updateSession: ({ params, body }) => withParams(SessionParams, params, "session", ({ id }) => engine.updateSession(id, body)),
    listMessages: ({ params }) => withParams(SessionParams, params, "session", ({ id }) => mapValue(engine.listMessages(id), (messages) => ({ messages }))),
    autoSendSession: ({ params, body, signal }) => withParamsAsync(SessionParams, params, "session", ({ id }) => autoSend(id, body, signal ?? closing)),
    steerSession: ({ params, body }) => withParams(SessionParams, params, "session", ({ id }) => engine.turns.steer(id, body)),
    exportSession: ({ params, query }) => withParams(SessionParams, params, "session", ({ id }) => engine.exportSession(id, query)),
    listAgents: () => ({ ok: true, value: { agents: engine.listAgents() } }),
    listPromptTemplates: () => ({ ok: true, value: { templates: [...engine.listPromptTemplates(), ...options.additionalPromptTemplates?.() ?? []] } }),
    searchSessions: ({ query }) => engine.searchSessions(query),
    getProject: () => fromProject(options.project, (port) => port.state()),
    saveProject: ({ body }) => {
      const parsed = SaveProjectRequest.safeParse(body);
      if (!parsed.success) return { ok: false, error: { kind: "invalid_input", message: parsed.error.message } };
      return fromProject(options.project, (port) => port.save(parsed.data));
    },
    listSpecs: () => fromFiles(() => ({ ok: true, value: { specs: listSpecs(status.workspace) } })),
    getSpecMap: ({ params, query }) =>
      withParamsAsync(SpecParams, params, "spec", async ({ id }) => {
        const parsed = SpecMapQuery.safeParse(query ?? {});
        if (!parsed.success) return { ok: false, error: { kind: "invalid_input", message: parsed.error.message } };
        if (!options.specMap) return { ok: false, error: { kind: "unavailable", message: "This Core runs without the Spec Map service." } };
        try { return await options.specMap.get(id, parsed.data); }
        catch { return { ok: false, error: { kind: "storage", message: "The Spec Map is unavailable right now." } }; }
      }),
    getSpec: ({ params, query }) =>
      withParams(SpecParams, params, "spec", ({ id }) => {
        const parsed = SpecContentQuery.safeParse(query ?? {});
        if (!parsed.success) return { ok: false, error: { kind: "invalid_input", message: parsed.error.message } };
        return fromFiles(() => readSpec(status.workspace, id, parsed.data.root));
      }),
    createSpec: ({ body }) => {
      const parsed = CreateSpecRequest.safeParse(body);
      if (!parsed.success) return { ok: false, error: { kind: "invalid_input", message: parsed.error.message } };
      return withSpecs(options.specs, (specs) => specs.create(parsed.data));
    },
    getSpecStatus: ({ params, query }) =>
      withParams(SpecParams, params, "spec", ({ id }) => {
        const parsed = SpecContentQuery.safeParse(query ?? {});
        if (!parsed.success) return { ok: false, error: { kind: "invalid_input", message: parsed.error.message } };
        return withSpecs(options.specs, (specs) => specs.status({ id, root: parsed.data.root }));
      }),
    startSpecPhase: ({ params, query, body }) => specPhase(options.specs, { params, query, body }, StartSpecPhaseRequest, (specs, target, phase, request) => specs.start(target, phase, request)),
    approveSpecPhase: ({ params, query, body }) => specPhase(options.specs, { params, query, body }, ApproveSpecPhaseRequest, (specs, target, phase, request) => specs.approve(target, phase, request)),
    requestSpecChanges: ({ params, query, body }) => specPhase(options.specs, { params, query, body }, RequestSpecChangesRequest, (specs, target, phase, request) => specs.requestChanges(target, phase, request)),
    executeSpecPlan: ({ params, query, body }) =>
      withParams(SpecParams, params, "spec", ({ id }) => {
        const parsedQuery = SpecContentQuery.safeParse(query ?? {});
        if (!parsedQuery.success) return { ok: false, error: { kind: "invalid_input", message: parsedQuery.error.message } };
        const request = ExecuteSpecPlanRequest.safeParse(body ?? {});
        if (!request.success) return { ok: false, error: { kind: "invalid_input", message: request.error.message } };
        return withSpecs(options.specs, (specs) => specs.execute({ id, root: parsedQuery.data.root }, request.data));
      }),
    reproduceBugfix: (input) => bugfixRoute(options.bugfix, input, (port, target, request) => mapValue(port.startReproduce(target, request), (started) => started.state)),
    fixBugfix: (input) => bugfixRoute(options.bugfix, input, (port, target, request) => mapValue(port.startFix(target, request), (started) => started.state)),
    stopBugfix: (input) => bugfixRoute(options.bugfix, { ...input, body: undefined }, (port, target) => port.stop(target)),
    getBugfix: (input) => bugfixRoute(options.bugfix, { ...input, body: undefined }, (port, target) => port.state(target)),
    runSpecTask: (input) => specTasks(options.tasks, input, SpecTaskParams, (port, { id, task }, root, request) => mapValue(port.startTask({ id, root, task }, request), (started) => started.state)),
    runAllSpecTasks: (input) => specTasks(options.tasks, input, SpecParams, (port, { id }, root, request) => mapValue(port.startAll({ id, root }, request), (started) => started.state)),
    stopSpecTasks: (input) => {
      const query = StopSpecTasksQuery.safeParse(input.query ?? {});
      if (!query.success) return { ok: false, error: { kind: "invalid_input", message: query.error.message } };
      return specTasks(options.tasks, { ...input, query: { root: query.data.root }, body: undefined }, SpecParams, (port, { id }, root) => port.stop({ id, root }, query.data.operationKey));
    },
    getSpecRun: (input) => {
      const query = SpecRunQuery.safeParse(input.query ?? {});
      if (!query.success) return { ok: false, error: { kind: "invalid_input", message: query.error.message } };
      const state = specTasks(options.tasks, { ...input, query: { root: query.data.root } }, SpecParams, (port, { id }, root) => port.state({ id, root }));
      if (!state.ok || query.data.activity !== "tools" || !state.value.current?.turnId) return state;
      const current = state.value.current, turn = options.engine.turns.get(current.turnId!);
      if (!turn.ok || turn.value.sessionId !== current.sessionId) return { ok: false, error: { kind: "conflict", message: "Worker turn ownership changed." } };
      const activity = options.engine.turns.workerTools(current.turnId!);
      return activity.ok ? { ok: true, value: { ...state.value, activity: { turnId: current.turnId!, ...activity.value } } } : activity;
    },
    listTaskReceipts: ({ params, query }) =>
      withParams(SpecParams, params, "spec", ({ id }) => {
        const parsed = TaskReceiptQuery.safeParse(query ?? {});
        if (!parsed.success) return { ok: false, error: { kind: "invalid_input", message: parsed.error.message } };
        return specTasks(options.tasks, { params, query: { root: parsed.data.root }, body: undefined }, SpecParams, (port) => mapValue(port.receipts({ id, root: parsed.data.root }, parsed.data.task), (receipts) => ({ receipts })));
      }),
    listPropertyTestOffers: ({ params, query }) => propertyTests(options.propertyTests, { params, query }, (port, target) => mapValue(port.offers(target), (offers) => ({ offers }))),
    addPropertyTests: ({ params, query, body }) =>
      propertyTests(options.propertyTests, { params, query }, (port, target) => {
        const request = AddPropertyTestsRequest.safeParse(body ?? {});
        if (!request.success) return { ok: false, error: { kind: "invalid_input", message: request.error.message } };
        return mapValue(port.add(target, request.data.criteria), (result) => ({ added: result.added.map((entry) => ({ ...entry })), offers: [...result.offers] }));
      }),
    listTurns: ({ params }) => withParams(SessionParams, params, "session", ({ id }) => mapValue(engine.turns.list(id), (turns) => ({ turns }))),
    createTurn: ({ params, body }) => withParams(SessionParams, params, "session", ({ id }) => engine.turns.submit(id, body)),
    getTurn: ({ params }) => withParams(TurnParams, params, "turn", ({ id }) => engine.turns.get(id)),
    getTurnResult: ({ params }) => withParams(TurnParams, params, "turn", ({ id }) => engine.getTurnResult(id)),
    abortTurn: ({ params }) => withParamsAsync(TurnParams, params, "turn", async ({ id }) => {
      const stopped = engine.turns.abort(id);
      if (stopped.ok) await options.memory?.stop?.(stopped.value.sessionId);
      return stopped;
    }),
    resumeTurn: ({ params }) => withParams(TurnParams, params, "turn", ({ id }) => engine.turns.resume(id)),
    completeReview: ({ params, body }) => withParamsAsync(TurnParams, params, "turn", ({ id }) => engine.turns.reviewTurn(id, body)),
    revertSession: ({ params, body }) => withParamsAsync(SessionParams, params, "session", ({ id }) => withChanges((changes) => changes.revert(id, body))),
    unrevertSession: ({ params }) => withParamsAsync(SessionParams, params, "session", ({ id }) => withChanges((changes) => changes.unrevert(id))),
    listChanges: ({ params }) => withParamsAsync(SessionParams, params, "session", ({ id }) => withChanges((changes) => changes.listChanges(id))),
    getTurnDiff: ({ params }) => withParamsAsync(ReviewTurnParams, params, "turn", ({ id, turn }) => withChanges((changes) => changes.turnChanges(id, turn))),
    getSnapshotFile: ({ params, query }) =>
      withParamsAsync(ReviewTurnParams, params, "turn", ({ id, turn }) => {
        const parsed = SnapshotFileQuery.safeParse(query ?? {});
        if (!parsed.success) return Promise.resolve({ ok: false, error: { kind: "invalid_input", message: parsed.error.message } });
        return withChanges((changes) => changes.snapshotFile(id, turn, parsed.data.path));
      }),
    acceptHunk: ({ params }) => withParamsAsync(ReviewHunkParams, params, "hunk", ({ id, turn, hunk }) => withChanges((changes) => changes.acceptHunk(id, turn, hunk))),
    rejectHunk: ({ params }) => withParamsAsync(ReviewHunkParams, params, "hunk", ({ id, turn, hunk }) => withChanges((changes) => changes.rejectHunk(id, turn, hunk))),
    acceptAllChanges: ({ params }) => withParamsAsync(ReviewTurnParams, params, "turn", ({ id, turn }) => withChanges((changes) => changes.acceptAll(id, turn))),
    rejectAllChanges: ({ params }) => withParamsAsync(ReviewTurnParams, params, "turn", ({ id, turn }) => withChanges((changes) => changes.rejectAll(id, turn))),
    listAttention: ({ query }) => mapValue(engine.turns.listAttention(query), (attention) => ({ attention })),
    answerAttention: ({ params, body }) => withParamsAsync(AttentionParams, params, "attention card", ({ id }) => engine.turns.answerAttention(id, body)),
    answerApproval: ({ params, body }) =>
      withParams(ApprovalParams, params, "approval", ({ id }) => {
        const decision = ApprovalDecisionRequest.safeParse(body);
        if (!decision.success) return { ok: false, error: { kind: "invalid_input", message: decision.error.message } };
        return engine.turns.answer(id, decision.data.decision);
      }),
  };
}

/**
 * Parse the body and query string at the boundary with the route's own schemas, and return the
 * parsed query (defaults applied).
 */
function parseRequest(definition: RouteDefinition, body: unknown, query: unknown): { ok: true; query: unknown } | { ok: false; message: string } {
  const problemIn = (error: z.ZodError, label: string) => `${label}: ${error.issues.map((issue) => `${issue.path.join(".") || label} ${issue.message}`).join("; ")}`;
  // Path params are checked by the handler so that a malformed id reads as "not found", not "bad request".
  if (definition.body) {
    const parsed = definition.body.safeParse(body ?? {});
    if (!parsed.success) return { ok: false, message: problemIn(parsed.error, "body") };
  }
  if (!definition.query) return { ok: true, query: undefined };
  const parsed = definition.query.safeParse(query ?? {});
  return parsed.success ? { ok: true, query: parsed.data } : { ok: false, message: problemIn(parsed.error, "query") };
}

/**
 * Build the Core's HTTP server. Every request, including unknown routes, the SSE stream, and
 * the OpenAPI document, passes the Host, Origin, and token checks first (see `security.ts`).
 * Start it with `listenLoopback`, never `listen` directly.
 */
export function createServer(options: ServerOptions): FastifyInstance {
  const guard = createRequestGuard({ token: options.token, ...(options.allowedOrigins ? { allowedOrigins: options.allowedOrigins } : {}) });
  const diagnosticRoutes = new Set([routes.health, routes.coreStatus, routes.getDoctor, routes.getAudit, routes.prepareSupport, routes.downloadSupport].map(route => route.method + " " + route.path));
  const header = (value: string | string[] | undefined): string | undefined => (Array.isArray(value) ? value.join(",") : value);
  const app: FastifyInstance = Fastify({
    ...(options.logger ? { loggerInstance: options.logger } : { logger: false }),
    // Room for a prompt with its four largest images (2 MiB each, base64-encoded).
    bodyLimit: 16 * 1024 * 1024,
    return503OnClosing: true,
    // Open SSE streams must not hold up shutdown.
    forceCloseConnections: true,
    // Errors Fastify raises before routing (a malformed URL) skip onRequest; guard them too,
    // and answer with our error shape instead of echoing the path.
    frameworkErrors: (_error, request, reply) => void rejectMalformed(request, reply),
  });
  const rejectMalformed = (request: FastifyRequest, reply: FastifyReply) => {
    const address = app.server.address();
    const port = typeof address === "object" && address !== null ? address.port : -1;
    const rejection = guard({ host: header(request.headers.host), origin: header(request.headers.origin), authorization: header(request.headers.authorization) }, port);
    if (rejection) return reply.code(rejection.status).send(errorBody(rejection.status === 401 ? "unauthorized" : "forbidden", rejection.message));
    return reply.code(400).send(errorBody("bad_request", "Malformed request"));
  };

  app.addHook("preHandler", async (request, reply) => {
    if (options.engine.turns.dataMaintenance && !["GET", "HEAD", "OPTIONS"].includes(request.method) && request.url.split("?")[0] !== "/mermaide/v1/storage/maintenance") return reply.code(503).send({ error: { code: "unavailable", message: "The Core is paused for native data maintenance." } });
  });
  app.addHook("onRequest", async (request, reply) => {
    const address = app.server.address();
    const port = typeof address === "object" && address !== null ? address.port : -1;
    // Only the browser routes go without the token, and only for the method they're served on.
    const tokenless = request.method === "GET" && request.routeOptions.url === BROWSER_PATHS.mcpOAuthCallback;
    const rejection = guard({ host: header(request.headers.host), origin: header(request.headers.origin), authorization: header(request.headers.authorization) }, port, { tokenless });
    if (!rejection) {
      if (options.diagnosticsOnly && !diagnosticRoutes.has(request.method + " " + request.routeOptions.url)) return reply.code(503).send(errorBody("unavailable", "This temporary Core serves diagnostics only. Retry normal work after Doctor exits."));
      if (request.routeOptions.url === routes.getOpenVsxMetadata.path && request.headers.origin !== undefined) return reply.code(403).send(errorBody("forbidden", "Registry metadata is available only to the extension host."));
      return;
    }
    // The path only: a query string can hold an OAuth code.
    request.log.warn({ reason: rejection.kind, path: request.url.split("?")[0] }, "request rejected");
    if (rejection.status === 401) void reply.header("www-authenticate", "Bearer");
    return reply.code(rejection.status).send(errorBody(rejection.status === 401 ? "unauthorized" : "forbidden", rejection.message));
  });

  app.setNotFoundHandler((_request, reply) => {
    void reply.code(404).send(errorBody("not_found", "No such route"));
  });
  app.setErrorHandler((error, request, reply) => {
    const clientStatus =
      error instanceof Error && "statusCode" in error && typeof error.statusCode === "number" && error.statusCode >= 400 && error.statusCode < 500
        ? error.statusCode
        : undefined;
    if (clientStatus === undefined) {
      request.log.error({ err: error }, "unhandled error");
      void reply.code(500).send(errorBody("internal", "Internal error"));
      return;
    }
    void reply.code(clientStatus).send(errorBody("bad_request", error instanceof Error ? error.message : "Bad request"));
  });

  let activeMutations = 0;
  let worktreeMergeActive = false;
  const autoClosing = new AbortController();
  const autoSignal = options.decisionSignal ? AbortSignal.any([autoClosing.signal, options.decisionSignal]) : autoClosing.signal;
  app.addHook("preClose", async () => { autoClosing.abort(); });
  const handlers = handlersFor(options, autoSignal);
  for (const [id, definition] of Object.entries(routes) as [RouteId, RouteDefinition][]) {
    app.route({
      method: definition.method,
      url: definition.path,
      handler: async (request, reply) => {
        const parsed = parseRequest(definition, request.body, request.query);
        if (!parsed.ok) return reply.code(400).send(errorBody("bad_request", parsed.message));
        const mutation = !["GET", "HEAD", "OPTIONS"].includes(definition.method) && id !== "putDataMaintenance";
        if (id === "putDataMaintenance" && worktreeMergeActive) return reply.code(409).send(errorBody("conflict", "A task worktree merge owns the Core pause until it finishes."));
        if (id === "putDataMaintenance" && DataMaintenance.parse(request.body).active && (activeMutations > 0 || options.dataMaintenanceBusy?.())) return reply.code(409).send(errorBody("conflict", "Finish or stop active drafts and background work before data maintenance."));
        if (mutation && options.engine.turns.dataMaintenance) return reply.code(503).send(errorBody("unavailable", "The Core is paused for native data maintenance."));
        const merge = id === "mergeWorktree";
        if (merge) {
          if (activeMutations > 0 || options.dataMaintenanceBusy?.()) return reply.code(409).send(errorBody("conflict", "Finish or stop active drafts and background work before merging a task worktree."));
          const paused = options.engine.turns.setDataMaintenance(true);
          if (!paused.ok) { const failure = statusFor(paused.error); return reply.code(failure.status).send(errorBody(failure.code, paused.error.message)); }
          worktreeMergeActive = true;
        }
        if (mutation) activeMutations++;
        try {
        const cancelled = new AbortController();
        const cancel = () => { if (!reply.raw.writableFinished) cancelled.abort(); };
        if (id === "autoSendSession") { request.raw.on("aborted", cancel); reply.raw.on("close", cancel); }
        let result;
        try { result = await handlers[id]({ params: request.params, body: request.body, query: parsed.query, signal: cancelled.signal }); }
        finally { request.raw.off("aborted", cancel); reply.raw.off("close", cancel); }
        if (!result.ok) {
          const { status, code } = statusFor(result.error);
          return reply.code(status).send(errorBody(code, result.error.message));
        }
        return reply.code(definition.successStatus).send(result.value);
        } finally {
          if (mutation) activeMutations--;
          if (merge) { worktreeMergeActive = false; options.engine.turns.setDataMaintenance(false); }
        }
      },
    });
  }

  // The OAuth redirect from an MCP server's authorization server (R6.4). The browser can't send
  // the token, so this route is tokenless: Host must be 127.0.0.1:<port> and Origin, if sent,
  // allowlisted (the onRequest guard); a fetch or subresource from a web page is refused by its
  // Sec-Fetch-Mode; and `state` must be a pending sign-in's, which is used up on first sight (so a
  // replay, a guess, or an expired one is a 400). The code alone is useless to anyone else: PKCE
  // ties it to the verifier in the keychain. Silent in the log, since the URL holds the code.
  app.get(BROWSER_PATHS.mcpOAuthCallback, { logLevel: "silent" }, async (request, reply) => {
    const page = (status: number, title: string, detail: string) =>
      reply
        .code(status)
        .headers({
          "content-type": "text/html; charset=utf-8",
          "cache-control": "no-store",
          "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
          "referrer-policy": "no-referrer",
          "x-content-type-options": "nosniff",
          "x-frame-options": "DENY",
        })
        .send(callbackPage(title, detail));
    const mode = header(request.headers["sec-fetch-mode"]);
    if (mode !== undefined && mode !== "navigate") return page(403, "Not allowed", "Open this link in the browser's address bar.");
    const mcp = options.mcp;
    if (!mcp) return page(503, "Sign-in unavailable", "This Mermaide Core runs without MCP servers.");
    const query = callbackQuery(request.query);
    const again = "Go back to Mermaide and choose Sign In on the server again.";
    if (!query.state) return page(400, "Sign-in link not valid", again);
    if (query.error !== undefined || query.code === undefined) {
      const ended = mcp.abandonSignIn({ state: query.state, error: query.error ?? "no_code" });
      return ended.ok ? page(400, "Sign-in didn't finish", `The sign-in to ${ended.value.name} was cancelled or refused. ${again}`) : page(400, "Sign-in link not valid", `It was already used, it expired, or Mermaide didn't start it. ${again}`);
    }
    const done = await mcp.completeSignIn({ state: query.state, code: query.code });
    if (done.ok) return page(200, "Signed in", `Mermaide is signed in to ${done.value.name}. You can close this tab.`);
    if (done.error.kind === "failed") {
      // The route logs nothing (its URL holds the code); the app logger has no URL in it.
      app.log.warn({ message: done.error.message }, "an MCP sign-in didn't finish");
      return page(502, "Sign-in didn't finish", `The server didn't accept the sign-in. ${again}`);
    }
    return page(400, "Sign-in link not valid", `It was already used, it expired, or Mermaide didn't start it. ${again}`);
  });

  const openapi = buildOpenApiDocument(options.version);
  app.get(STREAM_PATHS.openapi, async () => openapi);

  app.get(STREAM_PATHS.events, (request, reply) => {
    reply.hijack();
    const raw = reply.raw;
    raw.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
      "x-accel-buffering": "no",
    });
    const bus = options.engine.events;
    let closed = false;
    const stop = () => {
      if (closed) return;
      closed = true;
      clearInterval(heartbeat);
      unsubscribe();
    };
    // A client that stops reading must not make the Core buffer without limit. Past the cap the
    // stream ends, and the client reconnects with Last-Event-ID (or gets a reset).
    const send = (text: string) => {
      if (closed) return;
      raw.write(text);
      if (raw.writableLength > SSE_BUFFER_LIMIT_BYTES) {
        stop();
        raw.end();
      }
    };
    // Replay and subscribe in the same synchronous block, so no event can fall between them.
    const plan = planReplay(header(request.headers["last-event-id"]), bus);
    // Control events carry the current position as their id, so a client that drops before the
    // next event resumes from here instead of from nothing (or from a stale id).
    const here = eventId(bus.epoch, bus.lastSeq);
    raw.write(`id: ${here}\nevent: server.connected\ndata: ${JSON.stringify({ protocol: PROTOCOL_VERSION, epoch: bus.epoch, lastSeq: bus.lastSeq })}\n\n`);
    if (plan.kind === "reset") raw.write(`id: ${here}\nevent: server.reset\ndata: ${JSON.stringify(plan.reset)}\n\n`);
    const unsubscribe = bus.subscribe((event) => send(formatEvent(bus.epoch, event)));
    const heartbeat = setInterval(() => send(": keepalive\n\n"), 15_000);
    heartbeat.unref();
    request.raw.on("close", stop);
    if (plan.kind === "replay") for (const event of plan.events) send(formatEvent(bus.epoch, event));
  });

  return app;
}

/** Listen on 127.0.0.1 only (a random port when `port` is 0) and return the bound port. */
export async function listenLoopback(app: FastifyInstance, port: number): Promise<number> {
  await app.listen({ host: "127.0.0.1", port });
  const address = app.server.address();
  if (typeof address !== "object" || address === null || address.address !== "127.0.0.1") {
    await app.close();
    throw new Error("The Core only listens on 127.0.0.1");
  }
  return address.port;
}
