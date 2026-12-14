import { createHash, randomBytes } from "node:crypto";
import type { Attention, AttentionAnswer, AttentionId, CoreClient, SessionId, TurnId } from "@mermaide/protocol";
import { SurfaceStore, type SurfaceBinding, type SurfaceConfig } from "./store.ts";
import type { SurfaceInput, SurfaceMessage } from "./codecs.ts";

export interface SurfaceTurn { id: TurnId; sessionId: SessionId; state: string; operationKey: string | null }
export interface SurfaceCore {
  create(): Promise<SessionId>;
  submit(session: SessionId, prompt: string, operationKey: string): Promise<TurnId>;
  turn(id: TurnId): Promise<SurfaceTurn>;
  turns(session: SessionId): Promise<SurfaceTurn[]>;
  attention(session: SessionId): Promise<Attention[]>;
  answer(id: AttentionId, answer: AttentionAnswer): Promise<void>;
  stop(session: SessionId): Promise<void>;
  result(session: SessionId, turn: TurnId): Promise<string>;
}
const unavailable = () => new Error("Messaging Core operation is unavailable.");
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const terminal = (state: string) => ["completed", "failed", "interrupted"].includes(state);

export function createSurfaceCore(client: CoreClient): SurfaceCore {
  return {
    async create() { const r = await client.call("createSession", { body: { title: "Messaging session", mode: "supervised", agent: "build" } }); if (!r.ok) throw unavailable(); return r.value.id; },
    async submit(id, prompt, operationKey) { const r = await client.call("createTurn", { params: { id }, body: { prompt, operationKey } }); if (!r.ok || r.value.sessionId !== id) throw unavailable(); return r.value.id; },
    async turn(id) { const r = await client.call("getTurn", { params: { id } }); if (!r.ok || r.value.id !== id) throw unavailable(); return r.value; },
    async turns(id) { const r = await client.call("listTurns", { params: { id } }); if (!r.ok || r.value.turns.some(t => t.sessionId !== id)) throw unavailable(); return r.value.turns; },
    async attention(session) { const r = await client.call("listAttention", { query: { session, status: "pending" } }); if (!r.ok) throw unavailable(); return r.value.attention.filter(c => c.sessionId === session && c.status === "pending"); },
    async answer(id, answer) { const r = await client.call("answerAttention", { params: { id }, body: { ...(answer.optionId === null ? {} : { optionId: answer.optionId }), ...(answer.text === null ? {} : { text: answer.text }) } }); if (!r.ok || r.value.id !== id || r.value.status !== "answered") throw unavailable(); },
    async stop(id) { const r = await client.call("endSession", { params: { id } }); if (!r.ok || r.value.sessionId !== id) throw unavailable(); },
    async result(id, turn) { const r = await client.call("getTurnResult", { params: { id: turn } }); if (!r.ok || r.value.sessionId !== id || r.value.turnId !== turn || !terminal(r.value.state)) throw unavailable(); const text = r.value.reverted ? "This turn was reverted. Open the session in the IDE." : r.value.text || "No assistant text. Open this session in the IDE for tool output and verification receipts."; return text + (r.value.truncated ? "\n[Truncated; open the session in the IDE.]" : ""); },
  };
}
interface Button { binding: SurfaceBinding; card: AttentionId; digest: string; option: string | null; expires: number }
interface Options { config: SurfaceConfig; authority?: string; store: SurfaceStore; core: SurfaceCore; send: (room: string, message: SurfaceMessage) => Promise<void>; redact: (text: string) => string; clock?: () => number }

/** Per-configuration serialized Core client. Provider input can select only an owned binding or an opaque displayed button. */
export class SurfaceRuntime {
  readonly #o: Options;
  readonly #buttons = new Map<string, Button>();
  readonly #shown = new Map<string, { digest: string; expires: number }>();
  #work: Promise<void> = Promise.resolve();
  #queued = 0;
  #closed = false;
  constructor(options: Options) { this.#o = options; }
  get busy() { return this.#queued > 0; }
  #authority() { return this.#o.authority ?? digest(this.#o.config); }
  #now() { return (this.#o.clock ?? Date.now)(); }
  #allowed(user: string, room: string) { return !this.#closed && this.#o.store.current(this.#o.config) && this.#o.config.users.includes(user) && (this.#o.config.kind !== "telegram" || user === room); }
  #binding(user: string, room: string) { return this.#o.store.state().bindings.find(b => b.config === this.#o.config.id && b.authority === this.#authority() && b.user === user && b.room === room); }
  #owned(b: SurfaceBinding) { const current = this.#binding(b.user, b.room); return this.#allowed(b.user, b.room) && current?.session === b.session && current?.turn === b.turn && current?.operation === b.operation; }
  #save(binding: SurfaceBinding) {
    const state = this.#o.store.state(), ids = new Set(this.#o.store.config().map(c => c.id));
    state.bindings = state.bindings.filter(b => ids.has(b.config) && !(b.config === binding.config && b.user === binding.user && b.room === binding.room)); state.bindings.push(binding); this.#o.store.save(state);
  }
  #enqueue(action: () => Promise<void>) {
    this.#queued++; const task = this.#work.then(action); this.#work = task.catch(() => {}).finally(() => { this.#queued--; }); return task;
  }
  async #send(user: string, room: string, message: SurfaceMessage) {
    if (!this.#allowed(user, room)) return;
    const text = this.#o.redact(message.text); if (text.length > 1900) throw unavailable();
    await this.#o.send(room, { ...message, text });
  }
  receive(input: SurfaceInput): Promise<void> {
    if (!this.#allowed(input.user, input.room) || this.#queued >= 20 || Math.abs(this.#now() - input.at) > 5 * 60_000) return Promise.resolve();
    const key = digest([this.#o.config.id, this.#authority(), input.event]), state = this.#o.store.state();
    state.events = state.events.filter(e => e.at > this.#now() - 10 * 60_000);
    if (state.events.some(e => e.key === key) || state.events.length >= 200) return Promise.resolve();
    state.events.push({ key, at: this.#now() }); this.#o.store.save(state); // Durable admission before any asynchronous Core action or provider acknowledgement.
    return this.#enqueue(async () => {
      if (!this.#allowed(input.user, input.room)) return;
      try { await this.#handle(input, key); }
      catch { await this.#send(input.user, input.room, { text: "Operation unavailable or uncertain. Use status or inspect the session in the IDE; work is never retried automatically." }); }
    });
  }
  async #handle(input: SurfaceInput, key: string) {
    const { user, room } = input; let binding = this.#binding(user, room);
    if (input.action) { await this.#answer(user, room, input.action, null); return; }
    const match = /^\/?(new|say|status|stop|answer)(?:\s+([\s\S]*))?$/i.exec(input.text?.trim() ?? "");
    if (!match) { await this.#send(user, room, { text: "Commands: new <prompt>, say <prompt>, status, stop, answer <displayed code> <text>. Private chat only. Review changes in the IDE." }); return; }
    const command = match[1]!.toLowerCase(), text = match[2]?.trim() ?? "";
    if (command === "answer") { const answer = /^([a-f0-9]{32})\s+([\s\S]+)$/.exec(text); if (answer) await this.#answer(user, room, answer[1]!, answer[2]!); return; }
    if (command === "status") { if (binding) { await this.#poll(binding); binding = this.#binding(user, room); } await this.#send(user, room, { text: binding?.session ? `Session ${binding.session}\nTurn ${binding.turn ?? "submission uncertain; inspect the IDE"}` : "No messaging session. Use new <prompt>." }); return; }
    if (command === "stop") { if (binding?.session && this.#owned(binding)) { await this.#o.core.stop(binding.session); await this.#send(user, room, { text: `Stop requested for ${binding.session}.` }); } return; }
    if (!text || text.length > 8000) return;
    if (binding?.session && binding.turn) { const current = await this.#o.core.turn(binding.turn); if (!this.#owned(binding)) return; if (current.sessionId !== binding.session || !terminal(current.state)) { await this.#send(user, room, { text: "This session is still active. Answer its attention card, use stop, or open the IDE." }); return; } }
    if (binding && !binding.turn && binding.operation) { await this.#send(user, room, { text: "An earlier submission is uncertain. Inspect it in the IDE before configuring a new messaging session." }); return; }
    if (command === "new") {
      binding = { config: this.#o.config.id, authority: this.#authority(), user, room, session: null, turn: null, operation: "surface-" + key, delivered: null }; this.#save(binding);
      const session = await this.#o.core.create(); if (!this.#owned(binding)) return; binding = { ...binding, session }; this.#save(binding);
    }
    if (!binding?.session) { await this.#send(user, room, { text: "No messaging session. Use new <prompt>." }); return; }
    binding = { ...binding, operation: "surface-" + key, turn: null }; this.#save(binding);
    const turn = await this.#o.core.submit(binding.session!, text, binding.operation!); if (!this.#owned(binding)) return; binding = { ...binding, turn }; this.#save(binding);
    await this.#send(user, room, { text: `Accepted supervised work.\nSession ${binding.session}\nTurn ${turn}\nPermissions and budgets still apply; review edits in the IDE.` });
  }
  async #answer(user: string, room: string, id: string, text: string | null) {
    const button = this.#buttons.get(id); if (!button || button.binding.user !== user || button.binding.room !== room || button.expires <= this.#now() || !this.#owned(button.binding) || !button.binding.session) return;
    const cards = await this.#o.core.attention(button.binding.session), card = cards.find(c => c.id === button.card && c.sessionId === button.binding.session && c.status === "pending");
    if (!this.#owned(button.binding) || !card || digest(card) !== button.digest || !this.#preview(card)) return;
    if (text !== null ? button.option !== null || !card.allowText || !text.trim() || text.length > 8000 : button.option === null || !card.options.some(o => o.id === button.option)) return;
    for (const [key, value] of this.#buttons) if (value.card === card.id) this.#buttons.delete(key);
    this.#shown.delete(card.id);
    if (!this.#owned(button.binding)) return;
    await this.#o.core.answer(card.id, { optionId: button.option, text });
    await this.#send(user, room, { text: "Answer accepted by Core." });
  }
  #preview(card: Attention): string | undefined {
    if (!["question", "permission", "budget", "hook"].includes(card.kind)) return;
    const options = card.options.filter(o => card.kind !== "permission" || ["allow", "deny"].includes(o.id));
    if (options.length > 5 || options.some(o => o.label.length > 70)) return;
    const text = JSON.stringify({ kind: card.kind, summary: card.summary, detail: card.detail, options, allowText: card.allowText }, null, 2);
    if (text.length > 1400 || this.#o.redact(text) !== text) return;
    return text;
  }
  async #cards(binding: SurfaceBinding) {
    const cards = await this.#o.core.attention(binding.session!); if (!this.#owned(binding)) return;
    for (const card of cards.filter(c => c.sessionId === binding.session && c.status === "pending").slice(0, 5)) {
      if (card.turnId && card.turnId !== binding.turn) continue;
      const hash = digest(card), shown = this.#shown.get(card.id); if (shown?.digest === hash && shown.expires > this.#now()) continue;
      for (const [id, b] of this.#buttons) if (b.card === card.id || b.expires <= this.#now()) this.#buttons.delete(id);
      const preview = this.#preview(card), buttons: { id: string; label: string }[] = [], proposed: [string, Button][] = [];
      let text = preview ?? `Attention (${card.kind}) needs a complete private preview. Open session ${binding.session} in the IDE to answer it.`;
      if (preview && this.#buttons.size < 180) {
        for (const option of card.options.filter(o => card.kind !== "permission" || ["allow", "deny"].includes(o.id))) { const id = randomBytes(16).toString("hex"); buttons.push({ id, label: option.label }); proposed.push([id, { binding, card: card.id, digest: hash, option: option.id, expires: this.#now() + 10 * 60_000 }]); }
        if (card.allowText) { const id = randomBytes(16).toString("hex"); text += `\nReply: answer ${id} <text>`; proposed.push([id, { binding, card: card.id, digest: hash, option: null, expires: this.#now() + 10 * 60_000 }]); }
      }
      if (!this.#owned(binding)) return;
      await this.#send(binding.user, binding.room, { text, ...(buttons.length ? { buttons } : {}) });
      if (!this.#owned(binding)) return;
      for (const [id, value] of proposed) this.#buttons.set(id, value);
      if (this.#shown.size >= 200) this.#shown.delete(this.#shown.keys().next().value!);
      this.#shown.set(card.id, { digest: hash, expires: this.#now() + 10 * 60_000 });
    }
  }
  async #poll(binding: SurfaceBinding) {
    if (!binding.session || !this.#owned(binding)) return;
    if (!binding.turn && binding.operation) { const matches = (await this.#o.core.turns(binding.session)).filter(t => t.operationKey === binding.operation && t.sessionId === binding.session); if (!this.#owned(binding)) return; if (matches.length === 1) { binding = { ...binding, turn: matches[0]!.id }; this.#save(binding); } }
    if (!binding.turn) return;
    const turn = await this.#o.core.turn(binding.turn); if (!this.#owned(binding) || turn.sessionId !== binding.session) return;
    await this.#cards(binding); if (!this.#owned(binding)) return;
    if (terminal(turn.state) && binding.delivered !== binding.turn) {
      const output = this.#o.redact(await this.#o.core.result(binding.session!, binding.turn)); if (!this.#owned(binding)) return;
      const result = output.length > 1300 ? output.slice(0, 1300) + "\n[Truncated; open the session in the IDE.]" : output;
      await this.#send(binding.user, binding.room, { text: `${result}\n\nCore receipt: ${turn.state}\nSession ${binding.session}\nTurn ${binding.turn}` });
      if (this.#owned(binding)) this.#save({ ...binding, delivered: binding.turn });
    }
  }
  tick(): Promise<void> { return this.#enqueue(async () => {
    if (this.#closed || !this.#o.store.current(this.#o.config)) return;
    let failed = false;
    for (const b of this.#o.store.state().bindings.filter(b => b.config === this.#o.config.id && b.authority === this.#authority())) {
      try { await this.#poll(b); } catch { failed = true; }
    }
    if (failed) throw unavailable();
  }); }
  async close() { this.#closed = true; this.#buttons.clear(); this.#shown.clear(); await this.#work; }
}
