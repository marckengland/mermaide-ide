import { ResearchSources } from "@mermaide/protocol";
// The chat store in the extension host (design: "All surfaces read from the same extension-host
// store, which is fed by SSE"). It turns the Core's session and turn events into chat messages
// and publishes every change as ChatOps, which ChatSync relays to each chat view. No VS Code
// APIs here, so it runs in tests against a real Core.
import {
  addPart,
  appendReasoning,
  appendText,
  applyChatOps,
  AttentionEvent,
  AttentionList,
  EMPTY_CHAT,
  MessageList,
  SessionList,
  SessionStatus,
  SteerStatus,
  ToolCallStatus,
  Turn,
  TurnList,
  TurnState,
  TurnStop,
  type Attention,
  type ChatMessage,
  type ChatOp,
  type ChatPart,
  type ChatSelection,
  type ChatSessionSummary,
  type ChatSnapshot,
  type EventEnvelope,
  type RouteId,
  type SessionId,
  type StoredMessage,
  type WebviewCallError,
} from "@mermaide/protocol";
import { z } from "zod";
import { createStore, type StoreApi } from "zustand/vanilla";

export type CallResult = { readonly ok: true; readonly value: unknown } | { readonly ok: false; readonly error: WebviewCallError };
export type CoreCall = (route: RouteId, request: { readonly params?: Record<string, unknown>; readonly body?: unknown; readonly query?: Record<string, unknown> }) => Promise<CallResult>;

// The fields of the engine's events the chat uses (engine/src/events.ts). Parsed, never trusted.
const TurnStateEvent = z.object({ sessionId: z.string(), turnId: z.string(), from: TurnState.nullable(), to: TurnState, reason: z.string().nullable(), stop: TurnStop.optional() });
const TurnDeltaEvent = z.object({ sessionId: z.string(), turnId: z.string(), text: z.string() });
const ToolCallEvent = z.object({ sessionId: z.string(), turnId: z.string(), toolCallId: z.string().min(1), name: z.string().min(1), status: ToolCallStatus });
const NoticeEvent = z.object({ sessionId: z.string(), turnId: z.string(), kind: z.string().min(1), message: z.string() });
const SteerEvent = z.object({ sessionId: z.string(), turnId: z.string(), steerId: z.string().min(1), text: z.string(), status: SteerStatus });
const SessionStatusEvent = z.object({ sessionId: z.string(), status: SessionStatus });
const SessionRevertedEvent = z.object({ sessionId: z.string() });

const TERMINAL: ReadonlySet<TurnState> = new Set(["completed", "failed", "interrupted"]);
/** Replies whose streamed parts the store keeps (the most recent ones). */
const MAX_CACHED_REPLIES = 500;
const userId = (turnId: string) => `${turnId}:user`;
const assistantId = (turnId: string) => `${turnId}:assistant`;

function summarize(sessions: SessionList["sessions"]): ChatSessionSummary[] {
  return sessions.map((session) => ({
    id: session.id,
    title: session.title,
    status: session.status,
    pinned: session.pinned,
    createdAt: session.createdAt,
    model: session.model,
    effort: session.effort,
    agent: session.agent,
    mode: session.mode,
    revert: session.revert ? { turnId: session.revert.turnId, files: session.revert.files } : null,
  }));
}

/** A turn's prompt as the chat shows it: the text, then its references and images. */
function promptParts(turn: Turn): ChatPart[] {
  return [
    { type: "text", text: turn.prompt },
    ...turn.references.map((reference): ChatPart => ({ type: "reference", kind: reference.kind, label: reference.label, source: reference.source })),
    ...turn.images.map((image): ChatPart => ({ type: "image", name: image.name, mediaType: image.mediaType, bytes: image.bytes })),
  ];
}

/**
 * A reply rebuilt from the Core's stored messages: thinking, text, tool calls (with their
 * results' outcome), and steering messages in the order they happened, plus steering messages
 * that haven't reached the model (or never will).
 */
export function replyParts(turn: Turn, stored: readonly StoredMessage[]): ChatPart[] {
  const own = stored.filter((message) => message.turnId === turn.id);
  const results = new Map<string, boolean>();
  for (const message of own) for (const part of message.parts) if (part.type === "tool-result") results.set(part.callId, part.isError);
  const steers = new Map(turn.steers.map((steer) => [steer.id, steer]));
  const parts: ChatPart[] = [];
  for (const message of own) {
    for (const part of message.parts) {
      switch (part.type) {
        case "text":
          if (message.role === "assistant") parts.push({ type: "text", text: part.text });
          // Other user text in a reply is the engine's (tool-result notes, nudges), not the user's.
          else if (part.steerId !== undefined) parts.push({ type: "steer", steerId: part.steerId, text: part.text, status: steers.get(part.steerId)?.status ?? "injected" });
          break;
        case "reasoning":
          if (message.role === "assistant") parts.push({ type: "reasoning", text: part.text });
          break;
        case "tool-call": {
          const failed = results.get(part.callId);
          const status: ToolCallStatus = failed === undefined ? (TERMINAL.has(turn.state) ? "interrupted" : "pending") : failed ? "failed" : "completed";
          parts.push({ type: "tool", toolCallId: part.callId, name: part.name, status });
          break;
        }
        case "reference":
        case "image":
        case "tool-result":
          // References and images belong to the prompt; results show as their call's status.
          break;
        default: {
          const _exhaustive: never = part;
          return _exhaustive;
        }
      }
    }
  }
  const shown = new Set(parts.flatMap((part) => (part.type === "steer" ? [part.steerId] : [])));
  for (const steer of turn.steers) if (!shown.has(steer.id)) parts.push({ type: "steer", steerId: steer.id, text: steer.text, status: steer.status });
  return parts;
}

export class ChatStore {
  readonly store: StoreApi<ChatSnapshot>;
  readonly #listeners = new Set<(ops: readonly ChatOp[]) => void>();
  readonly #call: CoreCall;
  readonly #onLog: (line: string) => void;
  /** The chat shows the session with the newest turn until the user picks one. */
  #follow = true;
  /** Guards against an older load finishing after a newer one. */
  #generation = 0;
  /** Turns whose prompt is being fetched, so each is fetched once. */
  readonly #fetching = new Set<string>();
  readonly #refetch = new Set<string>();
  /**
   * Every reply's parts as streamed in this window, in any session. It keeps what the Core
   * doesn't store (recovery notices, text of a step still streaming), so a reply this window
   * saw is shown exactly as it streamed; other replies are rebuilt from the Core's messages.
   */
  readonly #parts = new Map<string, ChatPart[]>();
  /**
   * Turns whose every event this window saw, from the turn's creation, with no gap since. Only
   * their cached parts are complete; a finished turn outside this set is rebuilt from the Core.
   */
  readonly #complete = new Set<string>();

  constructor(options: { readonly call: CoreCall; readonly onLog?: (line: string) => void; readonly defaults?: ChatSelection }) {
    this.#call = options.call;
    this.#onLog = options.onLog ?? (() => undefined);
    this.store = createStore<ChatSnapshot>()(() => ({ ...EMPTY_CHAT, defaults: options.defaults ?? EMPTY_CHAT.defaults }));
  }

  get state(): ChatSnapshot {
    return this.store.getState();
  }

  /** Every change, as the ops that made it. Returns the function that stops listening. */
  onOps(listener: (ops: readonly ChatOp[]) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  #apply(ops: readonly ChatOp[]): void {
    if (ops.length === 0) return;
    this.store.setState((state) => applyChatOps(state, ops), true);
    for (const listener of this.#listeners) listener(ops);
  }

  #message(id: string): ChatMessage | undefined {
    const { messages } = this.state;
    for (let index = messages.length - 1; index >= 0; index--) if (messages[index]?.id === id) return messages[index];
    return undefined;
  }

  /** Apply one Core event. Events about sessions the chat isn't showing only update the session list. */
  handle(event: EventEnvelope): void {
    switch (event.type) {
      case "session.sources": {
        const data = z.object({ sessionId: z.string() }).safeParse(event.data);
        if (data.success && data.data.sessionId === this.state.activeSessionId) void this.#loadResearchSources(data.data.sessionId);
        return;
      }
      case "session.created":
      case "session.updated":
        void this.#loadSessions();
        return;
      case "session.reverted": {
        // "Restore to here" or its undo hid or showed turns (R11.2).
        const data = SessionRevertedEvent.safeParse(event.data);
        if (data.success) void this.reloadSession(data.data.sessionId);
        return;
      }
      case "session.status": {
        const data = SessionStatusEvent.safeParse(event.data);
        if (!data.success) return;
        const { sessions, activeSessionId } = this.state;
        if (!sessions.some((session) => session.id === data.data.sessionId)) {
          void this.#loadSessions();
          return;
        }
        this.#apply([{ op: "sessions", activeSessionId, sessions: sessions.map((session) => (session.id === data.data.sessionId ? { ...session, status: data.data.status } : session)) }]);
        return;
      }
      case "mermaide.attention": {
        // Cards of every session: any view can answer any of them (R2.12).
        const data = AttentionEvent.safeParse(event.data);
        if (data.success) this.noteAttention(data.data.attention);
        return;
      }
      case "turn.state": {
        const data = TurnStateEvent.safeParse(event.data);
        if (!data.success) return;
        if (data.data.from === null) this.#complete.add(data.data.turnId);
        if (!this.#showing(data.data.sessionId, data.data.from === null)) return;
        const { turnId, to, reason, stop } = data.data;
        const assistant = this.#ensureTurn(turnId);
        // A loop guard's stop shows as a summary card on the reply (R2.7).
        this.#apply([{ op: "upsert", message: { ...assistant, state: to, error: to === "failed" ? (reason ?? assistant.error) : assistant.error, ...(stop ? { stop } : {}) } }]);
        if (TERMINAL.has(to)) void this.#fetchTurn(turnId);
        return;
      }
      case "turn.delta":
      case "turn.reasoning": {
        const data = TurnDeltaEvent.safeParse(event.data);
        if (!data.success) return;
        const { sessionId, turnId, text } = data.data;
        const thinking = event.type === "turn.reasoning";
        const showing = this.#showing(sessionId, false);
        if (showing) this.#ensureTurn(turnId);
        // A turn first seen mid-stream starts from what's on screen (rebuilt from the Core), not from nothing.
        const cached = this.#parts.get(assistantId(turnId)) ?? [...(this.#message(assistantId(turnId))?.parts ?? [])];
        this.#remember(assistantId(turnId), thinking ? appendReasoning(cached, text) : appendText(cached, text));
        if (showing) this.#apply([{ op: thinking ? "appendReasoning" : "append", id: assistantId(turnId), text }]);
        return;
      }
      case "turn.tool_call": {
        const data = ToolCallEvent.safeParse(event.data);
        if (!data.success) return;
        const { sessionId, turnId, toolCallId, name, status } = data.data;
        const part: ChatPart = { type: "tool", toolCallId, name, status };
        this.#updateParts(sessionId, turnId, (parts) =>
          parts.some((candidate) => candidate.type === "tool" && candidate.toolCallId === toolCallId) ? parts.map((candidate) => (candidate.type === "tool" && candidate.toolCallId === toolCallId ? part : candidate)) : addPart(parts, part),
        );
        return;
      }
      case "turn.notice": {
        const data = NoticeEvent.safeParse(event.data);
        if (!data.success) return;
        const { sessionId, turnId, kind, message } = data.data;
        this.#updateParts(sessionId, turnId, (parts) => addPart(parts, { type: "notice", kind, message }));
        return;
      }
      case "turn.steer": {
        // Pending ones stay last (see addPart), so each shows where the model got it.
        const data = SteerEvent.safeParse(event.data);
        if (!data.success) return;
        const { sessionId, turnId, steerId, text, status } = data.data;
        const part: ChatPart = { type: "steer", steerId, text, status };
        this.#updateParts(sessionId, turnId, (parts) =>
          parts.some((candidate) => candidate.type === "steer" && candidate.steerId === steerId) ? parts.map((candidate) => (candidate.type === "steer" && candidate.steerId === steerId ? part : candidate)) : addPart(parts, part),
        );
        return;
      }
      default:
        return;
    }
  }

  /** Change a reply's parts, in the cache and, when its session is shown, in the store. */
  #updateParts(sessionId: string, turnId: string, update: (parts: ChatPart[]) => ChatPart[]): void {
    const showing = this.#showing(sessionId, false);
    const assistant = showing ? this.#ensureTurn(turnId) : undefined;
    const current = this.#parts.get(assistantId(turnId)) ?? (assistant ? [...assistant.parts] : []);
    const parts = update(current);
    this.#remember(assistantId(turnId), parts);
    if (assistant) this.#apply([{ op: "upsert", message: { ...(this.#message(assistantId(turnId)) ?? assistant), parts } }]);
  }

  /** Cache a reply's parts, keeping only the most recent replies. */
  #remember(id: string, parts: ChatPart[]): void {
    this.#parts.delete(id);
    this.#parts.set(id, parts);
    while (this.#parts.size > MAX_CACHED_REPLIES) {
      const oldest = this.#parts.keys().next().value;
      if (oldest === undefined) break;
      this.#parts.delete(oldest);
      this.#complete.delete(oldest.slice(0, oldest.lastIndexOf(":")));
    }
  }

  /**
   * Whether an event about `sessionId` changes the messages shown. A new turn in another session
   * switches the chat to it while the chat follows the newest turn.
   */
  #showing(sessionId: string, newTurn: boolean): boolean {
    const { activeSessionId } = this.state;
    if (activeSessionId === sessionId) return true;
    if (this.#follow && (activeSessionId === null || newTurn)) void this.#switchTo(sessionId);
    return false;
  }

  /** The turn's reply message, creating the turn's two messages if this is the first event about it. */
  #ensureTurn(turnId: string): ChatMessage {
    const existing = this.#message(assistantId(turnId));
    if (existing) return existing;
    // Placed after every known turn until the Core says where it goes (new turns are the newest).
    const ordinal = Math.max(0, ...this.state.messages.map((message) => message.ordinal)) + 1;
    const assistant: ChatMessage = { id: assistantId(turnId), turnId, ordinal, role: "assistant", parts: this.#parts.get(assistantId(turnId)) ?? [], state: "queued", error: null };
    this.#apply([
      { op: "upsert", message: { id: userId(turnId), turnId, ordinal, role: "user", parts: [], state: null, error: null } },
      { op: "upsert", message: assistant },
    ]);
    void this.#fetchTurn(turnId);
    return assistant;
  }

  /** Fill in a new turn's prompt and ordinal. */
  async #fetchTurn(turnId: string): Promise<void> {
    if (this.#fetching.has(turnId)) { this.#refetch.add(turnId); return; }
    this.#fetching.add(turnId);
    try {
      const result = await this.#call("getTurn", { params: { id: turnId } });
      const turn = result.ok ? Turn.safeParse(result.value) : undefined;
      if (!turn?.success) {
        this.#onLog(`[chat] couldn't load turn ${turnId}: ${result.ok ? "unexpected response" : result.error.message}`);
        return;
      }
      if (turn.data.sessionId !== this.state.activeSessionId) return;
      const user = this.#message(userId(turnId));
      const assistant = this.#message(assistantId(turnId));
      const ops: ChatOp[] = [];
      if (user) ops.push({ op: "upsert", message: { ...user, ordinal: turn.data.ordinal, parts: promptParts(turn.data) } });
      const stop = assistant?.stop ?? turn.data.stop;
      if (assistant) ops.push({ op: "upsert", message: { ...assistant, ordinal: turn.data.ordinal, error: assistant.error ?? turn.data.error, ...(stop ? { stop } : {}), ...(turn.data.routing?.length ? { routing: turn.data.routing } : {}) } });
      this.#apply(ops);
    } finally {
      this.#fetching.delete(turnId);
      if (this.#refetch.delete(turnId)) void this.#fetchTurn(turnId);
    }
  }

  /** The user picked a session: every chat view shows it, and the chat stops following new turns. */
  async select(sessionId: SessionId): Promise<void> {
    this.#follow = false;
    await this.#switchTo(sessionId);
  }

  /** The user is starting a new session: every chat view shows an empty chat until the first message creates it. */
  startNew(): void {
    this.#follow = false;
    this.#generation++;
    this.#apply([
      { op: "sessions", sessions: this.state.sessions, activeSessionId: null },
      { op: "messages", messages: [] },
      { op: "loading", loading: false },
    ]);
  }

  /** A card as the Core says it is now: a pending one is shown, an answered or cancelled one leaves every view. */
  noteAttention(attention: Attention): void {
    this.#apply([{ op: "attention", attention }]);
  }

  /** The agent, model, effort, and mode new sessions start with (the last choice, R2.10). */
  setDefaults(defaults: ChatSelection): void {
    this.#apply([{ op: "defaults", defaults }]);
  }

  async #switchTo(sessionId: string): Promise<void> {
    const { sessions } = this.state;
    const session = sessions.find((candidate) => candidate.id === sessionId);
    if (!session) {
      // A session the list doesn't have yet (just created): load the list, then show it.
      await this.#loadSessions();
      if (!this.state.sessions.some((candidate) => candidate.id === sessionId)) return;
    }
    const target = this.state.sessions.find((candidate) => candidate.id === sessionId);
    if (!target) return;
    if (target.id === this.state.activeSessionId) {
      await this.#loadMessages();
      return;
    }
    this.#apply([
      { op: "sessions", sessions: this.state.sessions, activeSessionId: target.id },
      { op: "messages", messages: [] },
    ]);
    await this.#loadMessages();
  }

  /** Reload everything from the Core: after it (re)starts, or when events were missed. */
  async refresh(): Promise<void> {
    // Events may have been missed, so no cached reply is known to be complete any more.
    this.#complete.clear();
    await Promise.all([this.#loadSessions(), this.#loadAttention()]);
    await this.#loadMessages();
  }

  /** Reload the session list, and the session's messages when it's the one shown (after a rewind or its undo). */
  async reloadSession(sessionId: string): Promise<void> {
    await this.#loadSessions();
    if (this.state.activeSessionId === sessionId) await this.#loadMessages();
  }

  /** Reload the pending cards (after an answer lost a race with another surface). */
  reloadAttention(): Promise<void> {
    return this.#loadAttention();
  }

  /** Every pending card, of every session. */
  async #loadAttention(): Promise<void> {
    const result = await this.#call("listAttention", { query: {} });
    const list = result.ok ? AttentionList.safeParse(result.value) : undefined;
    if (!list?.success) {
      this.#onLog(`[chat] couldn't load attention cards: ${result.ok ? "unexpected response" : result.error.message}`);
      return;
    }
    this.#apply([{ op: "attentionAll", attention: list.data.attention }]);
  }

  async #loadSessions(): Promise<void> {
    const result = await this.#call("listSessions", {});
    const list = result.ok ? SessionList.safeParse(result.value) : undefined;
    if (!list?.success) {
      this.#onLog(`[chat] couldn't load sessions: ${result.ok ? "unexpected response" : result.error.message}`);
      return;
    }
    const sessions = summarize(list.data.sessions);
    let { activeSessionId } = this.state;
    if (activeSessionId && !sessions.some((session) => session.id === activeSessionId)) activeSessionId = null;
    // Following: show the newest session. Pinned sessions are listed first, so look at creation times.
    const newest = sessions.reduce<ChatSessionSummary | undefined>((best, session) => (!best || session.createdAt > best.createdAt ? session : best), undefined);
    const adopt = activeSessionId === null && this.#follow ? (newest?.id ?? null) : null;
    this.#apply([{ op: "sessions", sessions, activeSessionId: activeSessionId ?? adopt }]);
    if (adopt) await this.#loadMessages();
  }

  /**
   * Rebuild the active session's messages from its turns and stored messages. A reply this
   * window streamed keeps what it streamed (notices included); a finished one from before is
   * rebuilt from the Core.
   */
  #researchGeneration = 0;
  async #loadResearchSources(sessionId: string): Promise<void> {
    const generation = ++this.#researchGeneration, chatGeneration = this.#generation;
    try {
      const response = await this.#call("listResearchSources", { params: { id: sessionId } });
      if (generation !== this.#researchGeneration || chatGeneration !== this.#generation || sessionId !== this.state.activeSessionId) return;
      const parsed = response.ok ? ResearchSources.safeParse(response.value) : undefined;
      if (!parsed?.success) { this.#onLog("[chat] Research sources could not be loaded."); return; }
      const ops: ChatOp[] = [];
      for (const message of this.state.messages) {
        if (message.role !== "assistant") continue;
        const sources = parsed.data.sources.filter(source => source.sessionId === sessionId && source.turnId === message.turnId).map(source => ({ url: source.url, title: source.title, kind: source.kind }));
        const parts: ChatPart[] = message.parts.filter(part => part.type !== "sources");
        if (sources.length) parts.push({ type: "sources", sources });
        // Keep metadata in the same replay cache as streamed parts.
        this.#parts.set(message.id, parts); ops.push({ op: "upsert", message: { ...message, parts } });
      }
      this.#apply(ops);
    } catch { this.#onLog("[chat] Research sources could not be loaded."); }
  }

  async #loadMessages(): Promise<void> {
    const sessionId = this.state.activeSessionId;
    if (!sessionId) return;
    const mine = ++this.#generation;
    this.#apply([{ op: "loading", loading: true }]);
    const [turnsResult, storedResult] = await Promise.all([this.#call("listTurns", { params: { id: sessionId } }), this.#call("listMessages", { params: { id: sessionId } })]);
    if (mine !== this.#generation || this.state.activeSessionId !== sessionId) return;
    const turns = turnsResult.ok ? TurnList.safeParse(turnsResult.value) : undefined;
    if (!turns?.success) {
      this.#onLog(`[chat] couldn't load session ${sessionId}: ${turnsResult.ok ? "unexpected response" : turnsResult.error.message}`);
      this.#apply([{ op: "loading", loading: false }]);
      return;
    }
    const stored = storedResult.ok ? MessageList.safeParse(storedResult.value) : undefined;
    if (!stored?.success) this.#onLog(`[chat] couldn't load the messages of ${sessionId}: ${storedResult.ok ? "unexpected response" : storedResult.error.message}`);
    const history = stored?.success ? stored.data.messages : [];
    // Merged against the store as it is now, so text streamed during the load is kept.
    const messages: ChatMessage[] = [];
    for (const turn of turns.data.turns) {
      // Turns hidden by "Restore to here" (R11.2) stay out of the chat.
      if (turn.reverted) continue;
      messages.push({ id: userId(turn.id), turnId: turn.id, ordinal: turn.ordinal, role: "user", parts: promptParts(turn), state: null, error: null });
      const shown = this.#message(assistantId(turn.id));
      // The cache wins while the turn runs (it has the step still streaming), or when this window saw all of it.
      const live = this.#parts.get(assistantId(turn.id));
      const trusted = live !== undefined && (!TERMINAL.has(turn.state) || this.#complete.has(turn.id) || !stored?.success);
      const parts = trusted ? live : stored?.success ? replyParts(turn, history) : (shown?.parts ?? []);
      if (shown || parts.length > 0 || !TERMINAL.has(turn.state) || turn.error) {
        const stop = turn.stop ?? shown?.stop;
        messages.push({ id: assistantId(turn.id), turnId: turn.id, ordinal: turn.ordinal, role: "assistant", parts, state: turn.state, error: turn.error ?? shown?.error ?? null, ...(stop ? { stop } : {}), ...(turn.routing?.length ? { routing: turn.routing } : {}) });
      }
    }
    this.#apply([
      { op: "messages", messages },
      { op: "loading", loading: false },
    ]);
    if (history.some(message => message.parts.some(part => part.type === "tool-call" && (part.name === "webfetch" || part.name === "websearch")))) await this.#loadResearchSources(sessionId);
  }
}
