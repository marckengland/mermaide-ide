import { realpathSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { setTimeout as pause } from "node:timers/promises";
import * as acp from "@agentclientprotocol/sdk";
import { Attention, SessionId, type CoreClient, type EventEnvelope, type RequestOf, type ResponseOf, type RouteId, type Turn, type StoredMessage } from "@mermaide/protocol";
import { z } from "zod";
import { MemorySessions, Workflow, type SessionBinding } from "./sessions.ts";
export * from "./sessions.ts";
export { ndJsonStream } from "@agentclientprotocol/sdk";

const modes = [
  { id: "vibe", name: "Vibe", description: "General coding with the build agent." },
  { id: "plan", name: "Plan", description: "Draft an approval-gated implementation plan." },
  { id: "spec", name: "Spec", description: "Start a requirements-first specification." },
  { id: "bugfix", name: "Bug Fix", description: "Reproduce, approve, fix, and verify a bug." },
];
type Peer = { sessionUpdate(params: acp.SessionNotification): Promise<void>; requestPermission(params: acp.RequestPermissionRequest): Promise<acp.RequestPermissionResponse> };
const peerOf = (client: acp.AgentContext): Peer => ({ sessionUpdate: (params) => client.notify("session/update", params), requestPermission: (params) => client.request("session/request_permission", params) });
type Active = { binding: SessionBinding; peer: Peer; cancelled: boolean; turn?: Turn; queue: Promise<void>; error?: Error; buffer: EventEnvelope[]; text: string; permissions: Set<string>; pending: number; done: Promise<void>; finish(): void; settling: boolean; terminal: boolean };
const Count = z.number().int().nonnegative().nullable();
const UsageRecord = z.object({ sessionId: SessionId, turnId: z.string(), step: z.number().int(), input: Count, output: Count, cacheRead: Count, cacheWrite: Count, reasoning: Count });
const invalid = (message: string) => new acp.RequestError(-32602, message);

export function createAcpAgent(options: { core: CoreClient; cwd: string; sessions?: MemorySessions; version: string; requireTerminalEvent?: boolean }) {
  return new CoreAgent(options);
}

class CoreAgent {
  readonly app: acp.AgentApp;
  readonly #cwd: string;
  readonly #sessions: MemorySessions;
  readonly #active = new Map<string, Active>();
  #initialized = false;
  #closed = false;
  #failure: Error | undefined;
  private readonly options: { core: CoreClient; cwd: string; sessions?: MemorySessions; version: string; requireTerminalEvent?: boolean };
  constructor(options: { core: CoreClient; cwd: string; sessions?: MemorySessions; version: string; requireTerminalEvent?: boolean }) {
    this.options = options;
    this.#cwd = realpathSync.native(options.cwd); this.#sessions = options.sessions ?? new MemorySessions();
    this.app = acp.agent({ name: "mermaide" })
      .onRequest("initialize", (ctx) => this.initialize(ctx.params))
      .onRequest("authenticate", () => { this.#ready(); return {}; })
      .onRequest("session/new", (ctx) => this.newSession(ctx.params))
      .onRequest("session/load", (ctx) => this.loadSession(ctx.params, peerOf(ctx.client)))
      .onRequest("session/list", (ctx) => this.listSessions(ctx.params))
      .onRequest("session/resume", (ctx) => this.resumeSession(ctx.params))
      .onRequest("session/close", (ctx) => this.closeSession(ctx.params))
      .onRequest("session/set_mode", (ctx) => this.setSessionMode(ctx.params))
      .onRequest("session/set_config_option", async (ctx) => {
        if (ctx.params.configId !== "workflow" || typeof ctx.params.value !== "string") throw invalid("Unknown configuration option.");
        await this.setSessionMode({ sessionId: ctx.params.sessionId, modeId: ctx.params.value });
        return { configOptions: this.#config(this.#binding(ctx.params.sessionId)) };
      })
      .onRequest("session/prompt", (ctx) => this.prompt(ctx.params, peerOf(ctx.client)))
      .onNotification("session/cancel", (ctx) => this.cancel(ctx.params));
  }
  #ready(): void { if (this.#failure) throw this.#failure; if (!this.#initialized || this.#closed) throw invalid("Initialize a live ACP connection first."); }
  async #call<K extends RouteId>(id: K, request: RequestOf<K>): Promise<ResponseOf<K>> {
    const result = await this.options.core.call(id, request);
    if (!result.ok) throw new acp.RequestError(-32603, result.error.message, { code: result.error.code });
    return result.value;
  }
  #root(params: { cwd: string; mcpServers?: unknown[]; additionalDirectories?: string[] | null }): void {
    if (params.mcpServers?.length) throw invalid("Client MCP servers are unsupported; review MCP configuration in Mermaide instead.");
    if (params.additionalDirectories?.length) throw invalid("Additional workspace roots are unsupported. Launch a separate adapter per workspace.");
    let cwd: string; try { cwd = realpathSync.native(params.cwd); } catch { throw invalid("The ACP workspace must exist."); }
    if (cwd !== this.#cwd) throw invalid("The ACP cwd must match the adapter's launch workspace.");
  }
  #binding(id: string): SessionBinding {
    this.#ready();
    const binding = this.#sessions.get(id);
    if (!binding || binding.cwd !== this.#cwd) throw invalid("Load this session in its workspace before using it.");
    return binding;
  }
  #mode(binding: SessionBinding) { return { currentModeId: binding.mode, availableModes: modes.map((mode) => ({ ...mode })) }; }
  #config(binding: SessionBinding): acp.SessionConfigOption[] { return [{ id: "workflow", name: "Workflow", type: "select", category: "mode", currentValue: binding.mode, options: modes.map((mode) => ({ value: mode.id, name: mode.name, description: mode.description })) }]; }
  async initialize(_params: acp.InitializeRequest): Promise<acp.InitializeResponse> {
    if (this.#initialized) throw invalid("ACP is already initialized.");
    this.#initialized = true;
    return { protocolVersion: acp.PROTOCOL_VERSION, agentInfo: { name: "mermaide", version: this.options.version }, authMethods: [], agentCapabilities: { loadSession: true, promptCapabilities: { embeddedContext: false }, mcpCapabilities: { http: false, sse: false }, sessionCapabilities: { list: {}, resume: {}, close: {} } } };
  }
  async newSession(params: acp.NewSessionRequest): Promise<acp.NewSessionResponse> {
    this.#ready(); this.#root(params);
    const core = await this.#call("createSession", { body: {} });
    const binding = this.#sessions.set({ id: core.id, coreId: core.id, cwd: this.#cwd, mode: "vibe", boundMode: "vibe" });
    return { sessionId: binding.id, modes: this.#mode(binding), configOptions: this.#config(binding) };
  }
  async #load(params: acp.LoadSessionRequest | acp.ResumeSessionRequest): Promise<SessionBinding> {
    this.#ready(); this.#root(params);
    const id = SessionId.parse(params.sessionId);
    if (this.#active.has(id)) throw invalid("This session has an active prompt.");
    const existing = this.#sessions.get(id);
    if (existing && existing.cwd !== this.#cwd) throw invalid("This session belongs to another workspace.");
    const core = await this.#call("getSession", { params: { id: existing?.coreId ?? id } });
    const mode: Workflow = core.type === "vibe" ? "vibe" : core.agent === "plan" ? "plan" : core.agent === "bugfix" ? "bugfix" : "spec";
    return this.#sessions.set(existing ?? { id, coreId: core.id, cwd: this.#cwd, mode, boundMode: mode });
  }
  async loadSession(params: acp.LoadSessionRequest, peer: Peer): Promise<acp.LoadSessionResponse> {
    const binding = await this.#load(params);
    const history = await this.#call("listMessages", { params: { id: binding.coreId } });
    const results = new Map(history.messages.flatMap((message) => message.parts.filter((part) => part.type === "tool-result").map((part) => [part.callId, part.isError] as const)));
    for (const message of history.messages) await this.#replay(binding.id, message, peer, results);
    return { modes: this.#mode(binding), configOptions: this.#config(binding) };
  }
  async resumeSession(params: acp.ResumeSessionRequest): Promise<acp.ResumeSessionResponse> {
    const binding = await this.#load(params); return { modes: this.#mode(binding), configOptions: this.#config(binding) };
  }
  async listSessions(params: acp.ListSessionsRequest): Promise<acp.ListSessionsResponse> {
    this.#ready(); if (params.cwd) this.#root({ cwd: params.cwd });
    if (params.cursor) throw invalid("Pagination cursors are unsupported.");
    const result = await this.#call("listSessions", {});
    const bindings = this.#sessions.list().filter((binding) => binding.cwd === this.#cwd);
    const byTarget = new Map(bindings.map((binding) => [binding.coreId, binding]));
    const remapped = new Set(bindings.filter((binding) => binding.coreId !== binding.id).map((binding) => binding.id));
    return { sessions: result.sessions.filter((session) => !session.parent && !remapped.has(session.id)).map((session) => ({ sessionId: byTarget.get(session.id)?.id ?? session.id, cwd: this.#cwd, title: session.title, updatedAt: session.updatedAt })) };
  }
  async setSessionMode(params: acp.SetSessionModeRequest): Promise<acp.SetSessionModeResponse> {
    const binding = this.#binding(params.sessionId);
    if (this.#active.has(binding.id)) throw invalid("Cancel or finish the active prompt before changing modes.");
    const parsed = Workflow.safeParse(params.modeId); if (!parsed.success) throw invalid("Unknown workflow mode.");
    this.#sessions.set({ ...binding, mode: parsed.data }); return {};
  }
  async #replay(id: string, message: StoredMessage, peer: Peer, results: Map<string, boolean>): Promise<void> {
    for (const part of message.parts) {
      if (part.type === "text") await peer.sessionUpdate({ sessionId: id, update: { sessionUpdate: message.role === "user" ? "user_message_chunk" : "agent_message_chunk", content: { type: "text", text: part.text } } });
      else if (part.type === "tool-call") await peer.sessionUpdate({ sessionId: id, update: { sessionUpdate: "tool_call", toolCallId: part.callId, title: part.name, status: results.has(part.callId) ? results.get(part.callId) ? "failed" : "completed" : "pending" } });
    }
  }
  #text(prompt: acp.ContentBlock[]): string {
    const pieces = prompt.map((part) => {
      if (part.type === "text") return part.text;
      if (part.type === "resource_link") return `[Resource: ${part.name}] ${part.uri}`;
      throw invalid("Only text and resource links are supported. Let Core read files through its permission and exclusion checks.");
    });
    const text = pieces.join("\n"); if (!text.trim() || text.length > 100_000) throw invalid("Provide between 1 and 100000 characters of text."); return text;
  }
  async prompt(params: acp.PromptRequest, peer: Peer): Promise<acp.PromptResponse> {
    let binding = this.#binding(params.sessionId);
    if (this.#active.has(binding.id)) throw invalid("This session already has an active prompt.");
    const text = this.#text(params.prompt);
    let finish!: () => void;
    const done = new Promise<void>((resolve) => { finish = resolve; });
    const active: Active = { binding, peer, cancelled: false, queue: Promise.resolve(), buffer: [], text: "", permissions: new Set(), pending: 0, done, finish, settling: false, terminal: false };
    this.#active.set(binding.id, active);
    try {
      const turns = await this.#call("listTurns", { params: { id: binding.coreId } });
      if (turns.turns.some((turn) => !["completed", "failed", "interrupted"].includes(turn.state))) throw invalid("This Core session is busy on another surface; finish or cancel it there.");
      if (active.cancelled) return { stopReason: "cancelled" };
      if (binding.mode !== binding.boundMode && binding.mode !== "vibe") {
        const result = await this.#call("executeCommand", { params: { id: binding.coreId }, body: { command: binding.mode, arguments: `acp-${randomUUID()} ${text}`, operationKey: randomUUID() } });
        if (result.kind !== "session" || !result.turn) throw new Error("Core did not start the requested workflow.");
        // Record ownership before persistence, which can fail after Core has started work.
        active.turn = result.turn;
        binding = { ...binding, coreId: result.session.id, boundMode: binding.mode };
        active.binding = binding;
        this.#sessions.set(binding);
      } else {
        if (binding.mode === "vibe" && binding.boundMode !== "vibe") {
          const created = await this.#call("executeCommand", { params: { id: binding.coreId }, body: { command: "new", selection: { agent: "build" }, operationKey: randomUUID() } });
          if (created.kind !== "session") throw new Error("Core did not create a Vibe session.");
          binding = { ...binding, coreId: created.session.id, boundMode: "vibe" };
          active.binding = binding;
          this.#sessions.set(binding);
        }
        if (active.cancelled) return { stopReason: "cancelled" };
        active.turn = await this.#call("createTurn", { params: { id: binding.coreId }, body: { prompt: text, ...(binding.mode === "vibe" ? { agent: "build" } : {}), operationKey: randomUUID() } });
      }
      for (const event of active.buffer.splice(0)) this.#dispatch(active, event);
      if (active.cancelled) await this.#abort(active);
      for (;;) {
        if (active.error) throw active.error;
        const turn = await this.#call("getTurn", { params: { id: active.turn.id } });
        if (turn.sessionId !== binding.coreId) throw new Error("Core turn ownership changed.");
        if (["completed", "failed", "interrupted"].includes(turn.state)) {
          if (this.options.requireTerminalEvent && !active.terminal) {
            const deadline = Date.now() + 5000;
            while (!active.terminal && !active.error && Date.now() < deadline) await pause(10);
            if (active.error) throw active.error;
            if (!active.terminal) throw new Error("Core event stream did not reach the completed turn; reload the ACP session.");
          }
          active.settling = true;
          const history = await this.#call("listMessages", { params: { id: binding.coreId } });
          // A notification may append another promise while a previous write is blocked.
          for (;;) { const tail = active.queue; await tail; if (tail === active.queue) break; }
          const durable = history.messages.filter((message) => message.turnId === turn.id && message.role === "assistant").flatMap((message) => message.parts.filter((part) => part.type === "text").map((part) => part.text)).join("");
          if (durable.startsWith(active.text) && durable.length > active.text.length) await peer.sessionUpdate({ sessionId: binding.id, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: durable.slice(active.text.length) } } });
          if (active.error) throw active.error;
          if (turn.error) await peer.sessionUpdate({ sessionId: binding.id, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `\n${turn.error}\n` } } });
          return { stopReason: active.cancelled || turn.state === "interrupted" ? "cancelled" : "end_turn", _meta: { "mermaide/turnState": turn.state } };
        }
        const cards = await this.#call("listAttention", { query: { session: binding.coreId } });
        for (const card of cards.attention) if (card.status === "pending" && card.turnId === turn.id) this.#permission(active, card);
        if (active.cancelled) await this.#abort(active);
        await pause(50);
      }
    } catch (error) {
      await this.#abort(active).catch(() => undefined);
      throw error;
    } finally { this.#active.delete(binding.id); active.finish(); }
  }
  async #abort(active: Active): Promise<void> { if (active.turn) { const result = await this.options.core.call("abortTurn", { params: { id: active.turn.id } }); if (!result.ok && result.error.status !== 409) throw new Error(result.error.message); } }
  async cancel(params: acp.CancelNotification): Promise<void> {
    const active = this.#active.get(params.sessionId); if (!active || active.cancelled) return;
    active.cancelled = true; await this.#abort(active);
  }
  async closeSession(params: acp.CloseSessionRequest): Promise<acp.CloseSessionResponse> { const binding = this.#binding(params.sessionId); await this.cancel(params); await this.#call("endSession", { params: { id: binding.coreId } }); return {}; }
  async close(): Promise<void> { this.#closed = true; const active = [...this.#active.values()]; await Promise.all(active.map((prompt) => this.cancel({ sessionId: prompt.binding.id }))); await Promise.all(active.map((prompt) => prompt.done)); }
  fail(error: Error): void { this.#failure = error; for (const active of this.#active.values()) { active.error = error; void this.cancel({ sessionId: active.binding.id }).catch(() => undefined); } }
  #enqueue(active: Active, action: () => Promise<void>): void {
    if (++active.pending > 1024) { this.fail(new Error("ACP update backlog exceeded its limit.")); return; }
    active.queue = active.queue.then(action).catch((error: unknown) => { active.error = error instanceof Error ? error : new Error("ACP update failed."); }).finally(() => { active.pending--; });
  }
  event(event: EventEnvelope): void {
    for (const active of this.#active.values()) {
      const data = event.data as Record<string, unknown> | null;
      if (!data || typeof data !== "object") continue;
      const record = data.record as Record<string, unknown> | undefined;
      const card = data.attention as Record<string, unknown> | undefined;
      const sessionId = data.sessionId ?? record?.sessionId ?? card?.sessionId;
      // Workflow startup may emit before the HTTP response supplies its new Core ID.
      if (!active.turn) { if (active.buffer.length < 1024) active.buffer.push(event); else this.fail(new Error("ACP startup event backlog exceeded its limit.")); continue; }
      if (sessionId === active.binding.coreId) this.#dispatch(active, event);
    }
  }
  #dispatch(active: Active, event: EventEnvelope): void {
    const data = event.data as Record<string, unknown>;
    if (event.type === "turn.state" && data.turnId === active.turn?.id && ["completed", "failed", "interrupted"].includes(String(data.to))) active.terminal = true;
    if (event.type === "mermaide.attention") { const parsed = Attention.safeParse(data.attention); if (parsed.success && parsed.data.turnId === active.turn?.id && parsed.data.status === "pending") this.#permission(active, parsed.data); return; }
    if (event.type === "model.usage") {
      const parsed = UsageRecord.safeParse(data.record); if (!parsed.success || parsed.data.turnId !== active.turn?.id || parsed.data.step < 0) return;
      this.#enqueue(active, async () => {
        const context = await this.#call("getPromptContext", { params: { id: active.binding.coreId } });
        const meta = { "mermaide/usage": parsed.data };
        if (context.budget?.window) await active.peer.sessionUpdate({ sessionId: active.binding.id, update: { sessionUpdate: "usage_update", used: context.budget.providerInputTokens ?? context.budget.inputTokens, size: context.budget.window, _meta: meta } });
        else await active.peer.sessionUpdate({ sessionId: active.binding.id, update: { sessionUpdate: "session_info_update", _meta: meta } });
      }); return;
    }
    if (data.turnId !== active.turn?.id) return;
    if ((event.type === "turn.delta" || event.type === "turn.reasoning") && typeof data.text === "string") {
      if (active.settling) return;
      const text = data.text; if (event.type === "turn.delta") active.text += text;
      this.#enqueue(active, () => active.peer.sessionUpdate({ sessionId: active.binding.id, update: { sessionUpdate: event.type === "turn.delta" ? "agent_message_chunk" : "agent_thought_chunk", content: { type: "text", text } } }));
    } else if (event.type === "turn.tool_call" && typeof data.toolCallId === "string" && typeof data.name === "string") {
      const toolCallId = data.toolCallId, title = data.name;
      this.#enqueue(active, () => active.peer.sessionUpdate({ sessionId: active.binding.id, update: { sessionUpdate: "tool_call", toolCallId, title, status: data.status === "completed" ? "completed" : ["failed", "denied", "aborted", "interrupted"].includes(String(data.status)) ? "failed" : ["pending", "awaiting_approval", "awaiting_answer"].includes(String(data.status)) ? "pending" : "in_progress" } }));
    }
  }
  #permission(active: Active, card: Attention): void {
    if (active.permissions.has(card.id) || active.cancelled) return; active.permissions.add(card.id);
    // Permission RPCs must not block the ordered output queue: cancellation can end a turn
    // while a client leaves its permission dialog unresolved.
    void (async () => {
      if (!card.options.length || card.allowText) {
        await active.peer.sessionUpdate({ sessionId: active.binding.id, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: `\n${card.summary}\nAnswer this free-text request in Mermaide, or cancel the ACP prompt.\n` } } }); return;
      }
      const allowed = card.kind === "permission" ? card.options.filter((option) => ["allow", "deny"].includes(option.id)) : card.options;
      const result = await active.peer.requestPermission({ sessionId: active.binding.id, toolCall: { toolCallId: card.id, title: card.summary, status: "pending", content: [{ type: "content", content: { type: "text", text: JSON.stringify(card.detail) } }] }, options: allowed.map((option) => ({ optionId: option.id, name: option.label, kind: ["deny", "reject", "stop", "dismiss"].includes(option.id) ? "reject_once" : "allow_once" })) });
      if (active.cancelled || this.#closed || this.#active.get(active.binding.id) !== active) return;
      const current = await this.#call("listAttention", { query: { session: active.binding.coreId } });
      if (!current.attention.some((attention) => attention.id === card.id && attention.status === "pending")) return;
      if (result.outcome.outcome === "cancelled") { await this.cancel({ sessionId: active.binding.id }); return; }
      const optionId = result.outcome.optionId;
      if (!allowed.some((option) => option.id === optionId)) throw invalid("The client returned an unoffered attention option.");
      const answered = await this.options.core.call("answerAttention", { params: { id: card.id }, body: { optionId } });
      if (!answered.ok) {
        if (answered.error.status === 409) {
          const latest = await this.#call("listAttention", { query: { session: active.binding.coreId } });
          if (!latest.attention.some((attention) => attention.id === card.id && attention.status === "pending")) return;
        }
        throw new Error(answered.error.message);
      }
    })().catch((error: unknown) => { if (!active.cancelled) { active.error = error instanceof Error ? error : new Error("ACP permission failed."); void this.cancel({ sessionId: active.binding.id }).catch(() => undefined); } });
  }
}
export * from "./client.ts";
