import{CrewNativeAction}from"./crew.ts";
import { z } from "zod";
import { SpecMapQuery } from "./spec-map.ts";
import { ArtifactOpen } from "./artifacts.ts";
import { BoardNativeAction } from "./board.ts";
import { WorkspaceLink } from "./editor.ts";
import { routes, type RouteId } from "./routes.ts";
import type { ChatPatch, ChatSnapshot } from "./chat.ts";
import { AgentName, AnswerAttentionRequest, AttentionId, EventEnvelope, ImagePart, SpecIdSchema, LocalOnlyHost, MAX_IMAGES, MAX_REFERENCES, ModelRef, ReasoningEffort, ReferenceKind, SessionId, SessionMode, TurnId } from "./schemas.ts";

/** Lines of a file, 1-based and inclusive: a `#File` range reference from the editor's selection (R35.1). */
export const ReferenceRange = z
  .object({ startLine: z.number().int().positive(), endLine: z.number().int().positive() })
  .refine((range) => range.endLine >= range.startLine, "endLine comes before startLine");
export type ReferenceRange = z.infer<typeof ReferenceRange>;
/** A `#` reference in the composer before it's resolved: what it points at, not its content. */
export const ChatReferenceChip = z.object({ kind: ReferenceKind, label: z.string().min(1).max(200), source: z.string().min(1).max(2000), range: ReferenceRange.optional() });
export type ChatReferenceChip = z.infer<typeof ChatReferenceChip>;

/**
 * The typed postMessage contract between Mermaide's webviews and the extension host
 * (design: "Why the webviews don't call the Core directly"). The extension host is the only
 * Core client; webviews subscribe to event types and get them relayed.
 */

/** What the extension host knows about the Core, as webviews see it. */
export const CoreState = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("starting") }),
  z.object({ kind: z.literal("healthy"), version: z.string(), protocol: z.number().int(), pid: z.number().int() }),
  z.object({ kind: z.literal("restarting"), attempt: z.number().int().positive(), inMs: z.number().int().nonnegative(), reason: z.string() }),
  z.object({ kind: z.literal("failed"), reason: z.string() }),
  z.object({ kind: z.literal("stopped") }),
]);
export type CoreState = z.infer<typeof CoreState>;

/** Every Core route id, for `core.call`. Each panel may only call the routes its host allows. */
export const RouteIdSchema = z.enum(Object.keys(routes) as [RouteId, ...RouteId[]]);

/** Correlates a request with its `result`. */
const RequestId = z.string().min(1).max(64);

export const SpecMapNavigation = z.object({ spec: SpecIdSchema, query: SpecMapQuery, snapshotId: z.string().regex(/^[a-f0-9]{64}$/), targetId: z.string().min(1).max(2000) }).strict();
export type SpecMapNavigation = z.infer<typeof SpecMapNavigation>;

/** Workbench commands a webview may run (links between panels). */
export const WebviewCommand = z.enum(["mermaide.billing.storeCredential", "mermaide.focus.toggle", "mermaide.usage.open", "mermaide.settings.open", "mermaide.core.showLogs", "mermaide.chat.openInEditor", "mermaide.changes.focus", "mermaide.storage.export", "mermaide.storage.import", "mermaide.storage.clean.sessions", "mermaide.storage.clean.telemetry", "mermaide.storage.clean.snapshots", "mermaide.storage.clean.tool_output", "mermaide.storage.clean.code_graph", "mermaide.storage.clean.docs_cache", "mermaide.storage.clean.agents"]);
export type WebviewCommand = z.infer<typeof WebviewCommand>;

/** Webview → host. Parsed at the boundary: webview content is untrusted. */
export const WebviewToHost = z.discriminatedUnion("type", [
  ArtifactOpen,
  z.object({
    type: z.literal("subscribe"),
    /** Event types to receive, for example `turn.delta`. `*` means every event. */
    events: z.array(z.string().min(1).max(100)).max(100),
  }),
  z.object({ type: z.literal("unsubscribe") }),
  z.object({ type: z.literal("core.status.get") }),
  SpecMapNavigation.extend({ type: z.literal("specMap.open"), id: RequestId }).strict(),
  z.object({type:z.literal("crew.action"),id:RequestId,request:CrewNativeAction}).strict(),
  z.object({ type: z.literal("board.action"), id: RequestId, request: BoardNativeAction }).strict(),
  /**
   * Call one Core route through the host, which holds the token. `request` is the typed client's
   * `{ params?, body?, query? }`; the Core validates it. Routes outside the panel's allowlist are refused.
   */
  z.object({ type: z.literal("core.call"), id: RequestId, route: RouteIdSchema, request: z.object({ params: z.record(z.string(), z.unknown()).optional(), body: z.unknown().optional(), query: z.record(z.string(), z.unknown()).optional() }).strict() }),
  /** Ask the user where to save a text file (a CSV export), then write it. */
  z.object({ type: z.literal("file.save"), id: RequestId, filename: z.string().regex(/^[A-Za-z0-9._-]{1,120}$/), content: z.string().max(64 * 1024 * 1024) }),
  z.object({ type: z.literal("command.run"), command: WebviewCommand }),
  /**
   * The Privacy page's local-only toggle (R24.3). The host writes the `mermaide.network.localOnly`
   * and `localOnlyAllowHosts` settings, then applies them to the Core (`putNetworkMode`), so the
   * settings and the Core never disagree. The result is the Core's `NetworkModeResult`.
   */
  z.object({ type: z.literal("network.set"), id: RequestId, localOnly: z.boolean(), allowHosts: z.array(LocalOnlyHost).max(100) }),
  /** Chat views (R1.5): ask for the host store's snapshot (on load, or after a missed patch). */
  z.object({ type: z.literal("chat.sync") }),
  WorkspaceLink.extend({ type: z.literal("chat.openLink"), id: RequestId }).strict(),
  /** Show another session in every chat view. */
  z.object({ type: z.literal("chat.select"), sessionId: SessionId }),
  /** This chat view has focus, so it's the one that announces streaming text to screen readers. */
  z.object({ type: z.literal("chat.focus") }),
  /**
   * Send the composer's message (R2.6, R2.9). The host resolves the references with the
   * workspace APIs, creates the session first when `sessionId` is null, and either queues a
   * turn or steers the running one. The result is the turn or steering message it created.
   */
  z.object({
    type: z.literal("chat.send"),
    id: RequestId,
    sessionId: SessionId.nullable(),
    text: z.string().min(1).max(100_000),
    references: z.array(ChatReferenceChip).max(MAX_REFERENCES),
    images: z.array(ImagePart).max(MAX_IMAGES),
    mode: z.enum(["queue", "steer", "auto"]),
  }),
  /** Ask the host to pick what a `#` reference points at (a file, folder, or spec). The result is a chip, or null when cancelled. */
  z.object({ type: z.literal("chat.pickReference"), id: RequestId, kind: ReferenceKind }),
  /** Start a new session: every chat view shows an empty composer, and the next message creates the session. */
  z.object({ type: z.literal("chat.newSession") }),
  /** Rename, pin, or pick the agent, model, or effort. With `sessionId` null it changes the defaults for new sessions. */
  z.object({
    type: z.literal("chat.updateSession"),
    id: RequestId,
    sessionId: SessionId.nullable(),
    patch: z
      .object({ title: z.string().trim().min(1).max(200).optional(), pinned: z.boolean().optional(), model: ModelRef.nullable().optional(), effort: ReasoningEffort.nullable().optional(), agent: AgentName.optional(), mode: SessionMode.optional() })
      .strict(),
  }),
  /**
   * Answer an attention card (R2.12), of any session. The Core resolves it once and tells every
   * surface, so the card leaves every view. The result is the answered card, or a 409 when it was
   * already answered differently somewhere else.
   */
  z.object({ type: z.literal("chat.answerAttention"), id: RequestId, attentionId: AttentionId, answer: AnswerAttentionRequest }),
  /** Export a session: the host asks for the format and where to save it. */
  z.object({ type: z.literal("chat.export"), id: RequestId, sessionId: SessionId }),
  z.object({ type: z.literal("chat.openInCli"), id: RequestId, sessionId: SessionId }).strict(),
  /**
   * "Restore to here" on a message (R11.2): the files go back to before its turn, and that turn
   * and the later ones are hidden. The result is the session, with the rewind it can undo.
   */
  z.object({ type: z.literal("chat.revert"), id: RequestId, sessionId: SessionId, turnId: TurnId }),
  /** Undo the session's last "Restore to here". */
  z.object({ type: z.literal("chat.unrevert"), id: RequestId, sessionId: SessionId }),
]);
export type WebviewToHost = z.infer<typeof WebviewToHost>;
/** The chat messages a webview sends; only views granted `chat` may send them. */
export type ChatRequest = Extract<WebviewToHost, { type: `chat.${string}` }>;
export const CHAT_REQUEST_TYPES = ["chat.sync", "chat.openLink", "chat.select", "chat.focus", "chat.send", "chat.pickReference", "chat.newSession", "chat.updateSession", "chat.export", "chat.openInCli", "chat.answerAttention", "chat.revert", "chat.unrevert"] as const satisfies readonly ChatRequest["type"][];

/** Why a webview request failed: the Core's HTTP status and error code, or a host-side reason. */
export interface WebviewCallError {
  readonly status: number;
  readonly code: string;
  readonly message: string;
}

/** Host → webview. */
export type HostToWebview =
  | { readonly type: "focus.layout"; readonly active: boolean }
  | { readonly type: "core.status"; readonly state: CoreState }
  | { readonly type: "core.event"; readonly event: EventEnvelope }
  /** Events were missed (the Core restarted, or the stream fell behind): refetch snapshots. */
  | { readonly type: "core.reset" }
  | { readonly type: "extensions.changed" }
  /** The chat store (R1.5): the whole state, then batches of ops on top of it. */
  | { readonly type: "chat.snapshot"; readonly snapshot: ChatSnapshot }
  | ({ readonly type: "chat.patch" } & ChatPatch)
  /** Whether this view is the one that announces streaming text (only one does, so it isn't read twice). */
  | { readonly type: "chat.bindDraft"; readonly sessionId: SessionId }
  | { readonly type: "chat.announcer"; readonly announce: boolean }
  /** Add references to this view's composer and focus it: code sent from the editor (R35.1). */
  | { readonly type: "chat.compose"; readonly references: readonly ChatReferenceChip[] }
  /** The answer to a `core.call`, `file.save`, or `network.set` with the same id. */
  | { readonly type: "result"; readonly id: string; readonly result: { readonly ok: true; readonly value: unknown } | { readonly ok: false; readonly error: WebviewCallError } };
