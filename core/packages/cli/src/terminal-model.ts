import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import path from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { type Attention, type CommandDefinition, type RequestOf, type ResponseOf, type RouteId, type Session, SessionId, type StoredMessage, type Turn, TurnId } from "@mermaide/protocol";
import { type ConnectedCore } from "./connect.ts";
import { ensurePrivateDir } from "./runfile.ts";
import { writeWindowsPrivateFile } from "../../storage/src/windows-privacy.ts";
import { terminalEvents } from "./terminal-events.ts";
import { z } from "zod";
const Delta = z.object({ sessionId: SessionId, turnId: TurnId, text: z.string().max(1_000_000) });
import { parseTerminalSubmission, terminalText, usageText } from "./terminal-text.ts";

export interface TerminalState {
  readonly session: Session | null; readonly messages: readonly StoredMessage[]; readonly turns: readonly Turn[]; readonly attention: readonly Attention[]; readonly commands: readonly CommandDefinition[];
  readonly streaming: Readonly<Record<string, string>>;
  readonly output: string; readonly usage: string; readonly error: string | null; readonly busy: boolean; readonly connected: boolean;
}
export class TerminalModel {
  #core: ConnectedCore; readonly #dataDir: string; readonly #reconnect: (session: SessionId) => Promise<ConnectedCore>;
  readonly #closing = new AbortController(); readonly #listeners = new Set<() => void>(); readonly #operations = new Map<string, string>();
  #state: TerminalState = { session: null, messages: [], turns: [], attention: [], commands: [], streaming: {}, output: "", usage: "Usage unavailable", error: null, busy: false, connected: true };
  #refreshing: Promise<void> | undefined; #refreshTimer: NodeJS.Timeout | undefined; #lastEventId: string | undefined; #pump: Promise<void> | undefined;
  constructor(input: { core: ConnectedCore; dataDir: string; reconnect: (session: SessionId) => Promise<ConnectedCore> }) { this.#core = input.core; this.#dataDir = input.dataDir; this.#reconnect = input.reconnect; }
  snapshot = (): TerminalState => this.#state;
  subscribe = (listener: () => void): (() => void) => { this.#listeners.add(listener); return () => this.#listeners.delete(listener); };
  #set(update: Partial<TerminalState>): void { if (this.#closing.signal.aborted) return; this.#state = { ...this.#state, ...update }; for (const listener of this.#listeners) listener(); }
  async #call<K extends RouteId>(id: K, input: RequestOf<K>): Promise<ResponseOf<K>> { const result = await this.#core.client.call(id, input); if (!result.ok) throw new Error(result.error.message.replaceAll(this.#core.token, "[redacted]")); return result.value; }
  async open(sessionId?: SessionId): Promise<void> {
    const session = sessionId ? await this.#call("getSession", { params: { id: sessionId } }) : await this.#call("createSession", { body: {} });
    const commands = await this.#call("listCommands", {}); this.#set({ session, commands: commands.commands }); await this.refresh(); this.#pump = this.#events();
  }
  async refresh(): Promise<void> {
    if (this.#refreshing) return this.#refreshing;
    const session = this.#state.session; if (!session) return;
    this.#refreshing = (async () => {
      const [current, messages, turns, attention, usage, commands] = await Promise.all([this.#call("getSession", { params: { id: session.id } }), this.#call("listMessages", { params: { id: session.id } }), this.#call("listTurns", { params: { id: session.id } }), this.#call("listAttention", { query: { session: session.id } }), this.#core.client.call("getUsage", { query: { group: "session", session: session.id, scope: "workspace" } }), this.#call("listCommands", {})]);
      if (this.#state.session?.id !== session.id) return;
      const streaming = { ...this.#state.streaming }; for (const turn of turns.turns) if (["completed", "failed", "interrupted"].includes(turn.state)) delete streaming[turn.id];
      this.#set({ session: current, commands: commands.commands, messages: messages.messages, turns: turns.turns, streaming, attention: attention.attention.filter((card) => card.status === "pending" && card.sessionId === session.id), usage: usage.ok ? usageText(usage.value) : "Usage unavailable" });
    })().catch((error: unknown) => { if (!this.#closing.signal.aborted) this.#set({ error: error instanceof Error ? error.message : "The session could not be refreshed." }); }).finally(() => { this.#refreshing = undefined; });
    return this.#refreshing;
  }
  #scheduleRefresh(): void { if (this.#refreshTimer) return; this.#refreshTimer = setTimeout(() => { this.#refreshTimer = undefined; void this.refresh(); }, 60); }
  async #events(): Promise<void> {
    while (!this.#closing.signal.aborted) {
      try {
        await terminalEvents({ core: this.#core, signal: this.#closing.signal, ...(this.#lastEventId ? { lastEventId: this.#lastEventId } : {}), onId: (id) => { this.#lastEventId = id; }, onConnected: () => { this.#set({ connected: true }); this.#scheduleRefresh(); }, onEvent: (event) => { if (event.type === "turn.delta") { const delta = Delta.safeParse(event.data); if (delta.success && delta.data.sessionId === this.#state.session?.id) { const text = (this.#state.streaming[delta.data.turnId] ?? "") + delta.data.text; this.#set({ streaming: { ...this.#state.streaming, [delta.data.turnId]: text.slice(-1_000_000) } }); } } this.#scheduleRefresh(); }, onReset: () => { this.#lastEventId = undefined; this.#scheduleRefresh(); } });
      } catch { if (this.#closing.signal.aborted) return; }
      if (this.#closing.signal.aborted) return;
      this.#set({ connected: false, error: "Core disconnected. Reconnecting; accepted actions will not be replayed." });
      try {
        await pause(500, undefined, { signal: this.#closing.signal });
        const health = await this.#core.client.call("health", {});
        if (!health.ok) {
          const session = this.#state.session; if (!session) return;
          const next = await this.#reconnect(session.id);
          if (!this.#core.signal.aborted&&!this.#core.transport&&next.run.pid === this.#core.run.pid && next.run.startedAt === this.#core.run.startedAt) await next.close();
          else { await this.#core.close(); this.#core = next; this.#lastEventId = undefined; }
        }
        await this.refresh(); this.#set({ error: null });
      } catch { if (!this.#closing.signal.aborted) await pause(1000, undefined, { signal: this.#closing.signal }).catch(() => undefined); }
    }
  }
  async submit(text: string): Promise<void> {
    const session = this.#state.session; if (!session || this.#state.busy || !text.trim()) return;
    this.#set({ busy: true, error: null });
    const identity = session.id + "\0" + text; const operationKey = this.#operations.get(identity) ?? "cli_" + randomUUID(); this.#operations.set(identity, operationKey);
    if (this.#operations.size > 32) this.#operations.delete(this.#operations.keys().next().value!);
    try {
      const request = parseTerminalSubmission(text, this.#state.commands.map(command => command.name));
      if (request.kind === "prompt") await this.#call("createTurn", { params: { id: session.id }, body: { prompt: request.text, operationKey } });
      else {
        const result = await this.#call("executeCommand", { params: { id: session.id }, body: { command: request.command, arguments: request.arguments, operationKey } });
        if (result.kind === "output") this.#set({ output: "/" + request.command + "\n" + result.text });
        else if (result.kind === "session") { this.#set({ session: result.session, messages: [], streaming: {}, turns: result.turn ? [result.turn] : [], attention: [], output: "Session " + result.session.id }); }
        else if (result.kind === "export") {
          const directory = path.join(this.#dataDir, "exports"); ensurePrivateDir(directory);
          const extension = result.export.mediaType === "text/markdown" ? ".md" : ".json";
          const file = path.join(directory, session.id + "-" + randomUUID() + extension);
          if (process.platform === "win32") writeWindowsPrivateFile(file, result.export.content);
          else writeFileSync(file, result.export.content, { flag: "wx", mode: 0o600 });
          this.#set({ output: "Exported session to " + file });
        }
      }
      this.#operations.delete(identity); await this.refresh();
    } catch (error) { this.#set({ error: error instanceof Error ? error.message : "The action failed. Retrying the same input keeps its operation key." }); throw error; }
    finally { this.#set({ busy: false }); }
  }
  async answer(text: string): Promise<void> {
    const card = this.#state.attention[0]; if (!card || this.#state.busy) return;
    const selected = /^\d+$/.test(text.trim()) ? card.options[Number(text.trim()) - 1] : card.options.find((option) => option.id === text.trim());
    if (!selected && !card.allowText) { this.#set({ error: "Enter the number or id of a displayed option." }); return; }
    this.#set({ busy: true, error: null });
    try { await this.#call("answerAttention", { params: { id: card.id }, body: selected ? { optionId: selected.id } : { text } }); await this.refresh(); }
    catch (error) { this.#set({ error: error instanceof Error ? error.message : "The answer was refused." }); throw error; }
    finally { this.#set({ busy: false }); }
  }
  async cancel(): Promise<boolean> {
    const pending = this.#state.turns.filter(candidate => !candidate.reverted && !["completed", "failed", "interrupted"].includes(candidate.state));
    const turn = pending.find(candidate => candidate.state !== "queued") ?? pending.at(-1);
    if (!turn) return false; await this.#call("abortTurn", { params: { id: turn.id } }); this.#set({ output: "Turn cancellation requested." }); await this.refresh(); return true;
  }
  async diff(): Promise<void> {
    const session = this.#state.session, turn = [...this.#state.turns].reverse().find((candidate) => !candidate.reverted);
    if (!session || !turn) { this.#set({ output: "No turn changes are available." }); return; }
    try { const result = await this.#call("getTurnDiff", { params: { id: session.id, turn: turn.id } }); this.#set({ output: "Changes for " + turn.id + "\n" + JSON.stringify(result.files, null, 2) }); }
    catch (error) { this.#set({ error: error instanceof Error ? error.message : "Changes are unavailable." }); }
  }
  async close(): Promise<void> { this.#closing.abort(); clearTimeout(this.#refreshTimer); await this.#core.close(); await this.#pump; this.#listeners.clear(); }
}

export function transcriptLines(state: TerminalState): string[] {
  const lines: string[] = [];
  for (const message of state.messages) {
    const content = message.parts.map((part) => part.type === "text" ? part.text : part.type === "tool-call" ? "[tool " + part.name + "]" : part.type === "tool-result" ? part.isError ? "[tool error]" : "[tool finished]" : part.type === "reference" ? "[reference " + part.label + "]" : "").filter(Boolean).join("\n");
    if (content) lines.push((message.role === "user" ? "You: " : "Assistant: ") + terminalText(content));
  }
  for (const [turnId, text] of Object.entries(state.streaming)) {
    const persisted = state.messages.filter((message) => message.turnId === turnId && message.role === "assistant").flatMap((message) => message.parts.filter((part) => part.type === "text").map((part) => part.text)).join("");
    const suffix = text.startsWith(persisted) ? text.slice(persisted.length) : persisted.includes(text) ? "" : text;
    if (suffix) lines.push("Assistant (streaming): " + terminalText(suffix));
  }
  return lines.flatMap((line) => line.split("\n"));
}
