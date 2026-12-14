// The webview's side of the host contract (@mermaide/protocol webview.ts). Webviews never talk
// to the Core: every request goes through the extension host, which holds the token and only
// runs the routes this panel was granted.
import { ChatPatch, ChatReferenceChip, ChatSnapshot, CoreState, EventEnvelope, MAX_REFERENCES, SessionId, type ChatRequest, type RouteId, type WebviewCallError, type WebviewCommand, type WebviewToHost, type SpecMapNavigation } from "@mermaide/protocol";
import { z } from "zod";

interface VsCodeApi {
  postMessage(message: WebviewToHost): void;
}
declare function acquireVsCodeApi(): VsCodeApi;

/** A request's outcome: the parsed value, or why it failed (Core HTTP status and code). */
export type CallResult<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: WebviewCallError };

/** Chat requests the host answers with a result (sending, picking a reference, updating, exporting). */
export type ChatCallRequest = Extract<ChatRequest, { readonly id: string }>;
type WithoutId<T> = T extends unknown ? Omit<T, "id"> : never;

/** What the host's chat store sends a chat view (see @mermaide/protocol chat.ts). */
export type ChatHostMessage =
  | { readonly kind: "snapshot"; readonly snapshot: ChatSnapshot }
  | { readonly kind: "patch"; readonly patch: ChatPatch }
  | { readonly kind: "bindDraft"; readonly sessionId: SessionId }
  | { readonly kind: "announcer"; readonly announce: boolean }
  /** References from the editor (R35.1) to add to this view's composer. */
  | { readonly kind: "compose"; readonly references: readonly ChatReferenceChip[] };
const ComposeReferences = z.array(ChatReferenceChip).min(1).max(MAX_REFERENCES);
export interface HostChannel {
  onFocusLayout?(listener: (active: boolean) => void): () => void;
  openArtifact?(params: { id: import("@mermaide/protocol").SessionId; artifact: string }): Promise<CallResult<unknown>>;
  crewAction?(request:{action:"setup"|"dispatch"|"dashboard"}):Promise<CallResult<unknown>>;
  boardAction?(request: import("@mermaide/protocol").BoardNativeAction): Promise<CallResult<unknown>>;
  call<S extends z.ZodType>(route: RouteId, request: { params?: Record<string, unknown>; body?: unknown; query?: Record<string, unknown> }, schema: S): Promise<CallResult<z.output<S>>>;
  save(filename: string, content: string): Promise<CallResult<unknown>>;
  openSpecMapTarget?(request: SpecMapNavigation): Promise<CallResult<unknown>>;
  command(command: WebviewCommand): void;
  /**
   * The Privacy page's local-only toggle: the host writes the `mermaide.network` settings, then
   * applies them to the Core. The value is the Core's NetworkModeResult (check it with the schema).
   */
  setNetwork(mode: { readonly localOnly: boolean; readonly allowHosts: readonly string[] }): Promise<CallResult<unknown>>;
  /** Each returns the function that removes the listener. */
  subscribe(events: readonly string[], listener: (event: EventEnvelope) => void): () => void;
  onStatus(listener: (state: CoreState) => void): () => void;
  onContributionsChanged?(listener:()=>void):()=>void;
  onReset(listener: () => void): () => void;
  /** Chat views: talk to the host's chat store. */
  chat(message: Exclude<ChatRequest, ChatCallRequest>): void;
  /** Chat views: a request the host answers. Picking a file or a save location waits on the user, so it may take minutes. */
  chatCall(message: WithoutId<ChatCallRequest>): Promise<CallResult<unknown>>;
  onChat(listener: (message: ChatHostMessage) => void): () => void;
}

const TIMEOUT_MS = 120_000;
/** Chat requests may wait on a dialog the user has open. */
const CHAT_TIMEOUT_MS = 30 * 60_000;

/** Messages the host sends, checked before use: a stale or foreign message is ignored. */
function parseHostMessage(data: unknown):
  | { kind: "focus"; active: boolean }
  | { kind: "status"; state: CoreState }
  | { kind: "event"; event: EventEnvelope }
  | { kind: "reset" }
  | { kind: "contributions" }
  | { kind: "result"; id: string; result: CallResult<unknown> }
  | { kind: "chat"; message: ChatHostMessage }
  | undefined {
  if (typeof data !== "object" || data === null || !("type" in data)) return undefined;
  switch (data.type) {
    case "focus.layout": return "active" in data && typeof data.active === "boolean" ? { kind: "focus", active: data.active } : undefined;
    case "core.status": {
      const state = CoreState.safeParse("state" in data ? data.state : undefined);
      return state.success ? { kind: "status", state: state.data } : undefined;
    }
    case "core.event": {
      const event = EventEnvelope.safeParse("event" in data ? data.event : undefined);
      return event.success ? { kind: "event", event: event.data } : undefined;
    }
    case "extensions.changed":return {kind:"contributions"};
    case "core.reset":
      return { kind: "reset" };
    case "chat.snapshot": {
      const snapshot = ChatSnapshot.safeParse("snapshot" in data ? data.snapshot : undefined);
      return snapshot.success ? { kind: "chat", message: { kind: "snapshot", snapshot: snapshot.data } } : undefined;
    }
    case "chat.patch": {
      const patch = ChatPatch.safeParse(data);
      return patch.success ? { kind: "chat", message: { kind: "patch", patch: patch.data } } : undefined;
    }
    case "chat.bindDraft": {
      const id = SessionId.safeParse("sessionId" in data ? data.sessionId : undefined);
      return id.success ? { kind: "chat", message: { kind: "bindDraft", sessionId: id.data } } : undefined;
    }
    case "chat.announcer":
      return "announce" in data && typeof data.announce === "boolean" ? { kind: "chat", message: { kind: "announcer", announce: data.announce } } : undefined;
    case "chat.compose": {
      const references = ComposeReferences.safeParse("references" in data ? data.references : undefined);
      return references.success ? { kind: "chat", message: { kind: "compose", references: references.data } } : undefined;
    }
    case "result": {
      if (!("id" in data) || typeof data.id !== "string" || !("result" in data) || typeof data.result !== "object" || data.result === null || !("ok" in data.result)) return undefined;
      const result = data.result;
      if (result.ok === true) return { kind: "result", id: data.id, result: { ok: true, value: "value" in result ? result.value : undefined } };
      const error = "error" in result && typeof result.error === "object" && result.error !== null ? result.error : {};
      const status = "status" in error && typeof error.status === "number" ? error.status : 0;
      const code = "code" in error && typeof error.code === "string" ? error.code : "internal";
      const message = "message" in error && typeof error.message === "string" ? error.message : "The request failed.";
      return { kind: "result", id: data.id, result: { ok: false, error: { status, code, message } } };
    }
    default:
      return undefined;
  }
}

/** Connect to the host. Call once per webview. */
export function connectHost(api: VsCodeApi = acquireVsCodeApi(), target: Pick<Window, "addEventListener"> = window): HostChannel {
  let next = 0;
  const pending = new Map<string, (result: CallResult<unknown>) => void>();
  const eventListeners = new Set<(event: EventEnvelope) => void>();
  const statusListeners = new Set<(state: CoreState) => void>();
  const contributionListeners = new Set<()=>void>();
  const resetListeners = new Set<() => void>();
  let focusActive = false;
  const focusListeners = new Set<(active: boolean) => void>();
  const chatListeners = new Set<(message: ChatHostMessage) => void>();
  let events: string[] = [];

  target.addEventListener("message", (message: Event) => {
    const parsed = parseHostMessage("data" in message ? message.data : undefined);
    if (!parsed) return;
    switch (parsed.kind) {
      case "focus": focusActive = parsed.active; for (const listener of focusListeners) listener(focusActive); break;
      case "status":
        for (const listener of statusListeners) listener(parsed.state);
        break;
      case "event":
        for (const listener of eventListeners) listener(parsed.event);
        break;
      case "contributions":for(const listener of contributionListeners)listener();break;
      case "reset":
        for (const listener of resetListeners) listener();
        break;
      case "result":
        pending.get(parsed.id)?.(parsed.result);
        pending.delete(parsed.id);
        break;
      case "chat":
        for (const listener of chatListeners) listener(parsed.message);
        break;
      default: {
        const _exhaustive: never = parsed;
        return _exhaustive;
      }
    }
  });

  const request = (id: string, message: WebviewToHost, timeoutMs = TIMEOUT_MS) =>
    new Promise<CallResult<unknown>>((resolve) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        resolve({ ok: false, error: { status: 0, code: "timeout", message: "The request took too long." } });
      }, timeoutMs);
      pending.set(id, (result) => {
        clearTimeout(timer);
        resolve(result);
      });
      api.postMessage(message);
    });

  return {
    onFocusLayout(listener) { focusListeners.add(listener); listener(focusActive); return () => focusListeners.delete(listener); },
    openArtifact(input) { const id = `r${++next}`; return request(id, { type: "artifact.open", id, sessionId: input.id, artifact: input.artifact }); },
    async call(route, input, schema) {
      const id = `r${++next}`;
      const result = await request(id, { type: "core.call", id, route, request: input });
      if (!result.ok) return result;
      // The host relays what the Core sent; check it against the route's schema anyway.
      const parsed = schema.safeParse(result.value);
      return parsed.success ? { ok: true, value: parsed.data } : { ok: false, error: { status: 0, code: "invalid_response", message: parsed.error.message } };
    },
    openSpecMapTarget(input) {
      const id = `r${++next}`;
      return request(id, { type: "specMap.open", id, ...input });
    },
    crewAction(input){const id=`r${++next}`;return request(id,{type:"crew.action",id,request:input});},
    boardAction(input) {
      const id = `r${++next}`;
      return request(id, { type: "board.action", id, request: input });
    },
    save(filename, content) {
      const id = `r${++next}`;
      return request(id, { type: "file.save", id, filename, content });
    },
    command(command) {
      api.postMessage({ type: "command.run", command });
    },
    setNetwork(mode) {
      const id = `r${++next}`;
      return request(id, { type: "network.set", id, localOnly: mode.localOnly, allowHosts: [...mode.allowHosts] });
    },
    subscribe(types, listener) {
      eventListeners.add(listener);
      events = [...new Set([...events, ...types])];
      api.postMessage({ type: "subscribe", events });
      return () => eventListeners.delete(listener);
    },
    onStatus(listener) {
      statusListeners.add(listener);
      api.postMessage({ type: "core.status.get" });
      return () => statusListeners.delete(listener);
    },
    onContributionsChanged(listener){contributionListeners.add(listener);return()=>contributionListeners.delete(listener);},
    onReset(listener) {
      resetListeners.add(listener);
      return () => resetListeners.delete(listener);
    },
    chat(message) {
      api.postMessage(message);
    },
    chatCall(message) {
      const id = `r${++next}`;
      // Spread onto a fresh object: `id` makes it the full request the host parses.
      const full = { ...message, id } as ChatCallRequest;
      return request(id, full, CHAT_TIMEOUT_MS);
    },
    onChat(listener) {
      chatListeners.add(listener);
      return () => chatListeners.delete(listener);
    },
  };
}
