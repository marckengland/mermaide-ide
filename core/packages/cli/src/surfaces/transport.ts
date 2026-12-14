import { setTimeout as delay } from "node:timers/promises";
import type { Egress } from "@mermaide/egress";
import { decodeSurface, encodeSurface, record, type SurfaceInput, type SurfaceMessage } from "./codecs.ts";
import type { SurfaceConfig } from "./store.ts";
type Socket = ReturnType<Egress["webSocket"]>;
interface Options {
  config: SurfaceConfig; token: string; appToken?: string; signal: AbortSignal; network: Pick<Egress, "fetch" | "webSocket">;
  current: () => boolean; receive: (input: SurfaceInput) => Promise<void>; offset: () => number; saveOffset: (value: number) => void; warn?: () => void;
}
const unavailable = () => new Error("Messaging provider is unavailable. Check credentials, scopes, local-only settings and private-chat setup.");
class FatalGatewayError extends Error {}
const safeSocket = (value: unknown, kind: "slack" | "discord"): URL => {
  if (typeof value !== "string") throw unavailable(); const url = new URL(value);
  if (url.protocol !== "wss:" || url.username || url.password || url.port || (kind === "slack" ? !(url.hostname.endsWith(".slack.com") && /^wss(?:-|\.)/.test(url.hostname)) : url.hostname !== "gateway.discord.gg")) throw unavailable();
  return url;
};

/** Outbound-only provider protocols. Tokens, signed URLs and provider error bodies never leave this transport. */
export class SurfaceTransport {
  readonly #o: Options;
  #ready = false;
  #cooldown = 0;
  #team = "";
  #bot = "";
  #session = "";
  #sequence: number | null = null;
  #resume = "";
  readonly #rooms = new Map<string, string>();
  constructor(options: Options) {
    if (![options.token, ...(options.appToken ? [options.appToken] : [])].every(t => /^[A-Za-z0-9_:.=-]{1,512}$/.test(t))) throw unavailable();
    this.#o = options;
  }
  #check() { this.#o.signal.throwIfAborted(); if (!this.#o.current() || Date.now() < this.#cooldown) throw unavailable(); }
  async #pause(ms: number) { await delay(ms, undefined, { signal: this.#o.signal }); }
  async #request(path: string, body?: unknown, credential = this.#o.token): Promise<unknown> {
    this.#check(); const kind = this.#o.config.kind;
    const base = kind === "slack" ? "https://slack.com/api/" : kind === "discord" ? "https://discord.com/api/v10/" : `https://api.telegram.org/bot${this.#o.token}/`;
    const response = await this.#o.network.fetch(base + path, { purpose: `messaging:${kind}`, method: body === undefined ? "GET" : "POST", redirect: "error", signal: AbortSignal.any([this.#o.signal, AbortSignal.timeout(35_000)]), headers: { "content-type": "application/json", ...(kind === "telegram" || path.startsWith("interactions/") ? {} : { authorization: `${kind === "discord" ? "Bot" : "Bearer"} ${credential}` }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    let bytes = 0; const chunks: Uint8Array[] = [], reader = response.body?.getReader();
    try { if (reader) for (;;) { const part = await reader.read(); if (part.done) break; bytes += part.value.byteLength; if (bytes > 65_536) throw unavailable(); chunks.push(part.value); } }
    finally { await reader?.cancel().catch(() => {}); }
    if (kind === "discord" && response.status === 204 && bytes === 0) { this.#check(); return null; }
    let data: unknown; try { data = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { throw unavailable(); }
    const object = record(data);
    if (response.status === 429 || object.error_code === 429) { const seconds = Number(response.headers.get("retry-after") ?? record(object.parameters).retry_after ?? object.retry_after ?? 5); this.#cooldown = Date.now() + Math.max(1000, Math.min(300_000, Number.isFinite(seconds) ? seconds * 1000 : 5000)); throw unavailable(); }
    if (!response.ok || kind !== "discord" && object.ok !== true) throw unavailable();
    this.#check(); return kind === "telegram" ? object.result : data;
  }
  async send(room: string, message: SurfaceMessage) {
    this.#check(); if (!this.#ready || !/^[A-Za-z0-9_-]{1,50}$/.test(room)) throw unavailable();
    const kind = this.#o.config.kind;
    await this.#request(kind === "slack" ? "chat.postMessage" : kind === "discord" ? `channels/${room}/messages` : "sendMessage", encodeSurface(kind, room, message));
  }
  async #deliver(payload: unknown) {
    this.#check(); const input = decodeSurface(this.#o.config.kind, payload, Date.now());
    if (!input || !this.#o.config.users.includes(input.user) || input.tenant !== undefined && input.tenant !== this.#team) return;
    if (this.#o.config.kind === "discord" && this.#rooms.get(input.room) !== input.user) {
      const room = record(await this.#request(`channels/${input.room}`)), recipients = room.recipients;
      if (room.id !== input.room || room.type !== 1 || !Array.isArray(recipients) || recipients.length !== 1 || record(recipients[0]).id !== input.user) return;
      if (this.#rooms.size >= 60) this.#rooms.clear(); this.#rooms.set(input.room, input.user);
    }
    this.#check(); await this.#o.receive(input);
  }
  async #socket(url: URL, frame: (data: Record<string, unknown>, socket: Socket, close: () => void) => void, opened: (close: () => void) => void = () => {}, closed: (code: number) => void = () => {}) {
    this.#check(); const connection = new AbortController(), signal = AbortSignal.any([this.#o.signal, connection.signal]);
    const ws = this.#o.network.webSocket(url, { purpose: `messaging:${this.#o.config.kind}`, signal });
    const timeout = setTimeout(() => connection.abort(), 15_000);
    try {
      await new Promise<void>((resolve, reject) => {
        ws.addEventListener("open", () => { clearTimeout(timeout); this.#ready = true; opened(() => connection.abort()); }, { once: true });
        ws.addEventListener("close", event => { closed(event.code); resolve(); }, { once: true }); ws.addEventListener("error", () => reject(unavailable()), { once: true });
        ws.addEventListener("message", event => {
          try { this.#check(); if (typeof event.data !== "string" || Buffer.byteLength(event.data) > 65_536) throw unavailable(); frame(record(JSON.parse(event.data)), ws, () => connection.abort()); }
          catch { connection.abort(); }
        });
      });
    } finally { clearTimeout(timeout); this.#ready = false; connection.abort(); }
  }
  async #slack() {
    const auth = record(await this.#request("auth.test", {})); if (typeof auth.team_id !== "string" || typeof auth.bot_id !== "string") throw unavailable(); this.#team = auth.team_id;
    if (!this.#o.appToken) throw unavailable(); const opened = record(await this.#request("apps.connections.open", {}, this.#o.appToken));
    await this.#socket(safeSocket(opened.url, "slack"), (data, socket, close) => {
      if (data.type === "disconnect") { if (data.reason !== "warning") close(); return; }
      const envelope = data.envelope_id; if (typeof envelope !== "string" || !/^[\w-]{1,120}$/.test(envelope)) return;
      const admitted = this.#deliver(data); socket.send(JSON.stringify({ envelope_id: envelope })); void admitted.catch(() => this.#o.warn?.());
    });
  }
  async #discord() {
    const bot = record(await this.#request("users/@me")); if (bot.bot !== true || typeof bot.id !== "string") throw unavailable(); this.#bot = bot.id;
    const gateway = record(await this.#request("gateway/bot")), limit = record(gateway.session_start_limit);
    if (limit.remaining === 0 && !this.#session) { const wait = Number(limit.reset_after); this.#cooldown = Date.now() + (Number.isFinite(wait) ? Math.max(5000, wait) : 60_000); throw unavailable(); }
    const url = safeSocket(this.#resume || gateway.url, "discord"); url.search = "?v=10&encoding=json";
    let heartbeat: ReturnType<typeof setInterval> | undefined, hello: ReturnType<typeof setTimeout> | undefined, awaiting = false, closeCode = 1000;
    try {
      await this.#socket(url, (data, socket, close) => {
        if (Number.isSafeInteger(data.s)) this.#sequence = data.s as number;
        const send = (value: unknown) => socket.send(JSON.stringify(value));
        const beat = () => { if (awaiting) { close(); return; } awaiting = true; send({ op: 1, d: this.#sequence }); };
        if (data.op === 10) {
          clearTimeout(hello); if (heartbeat) { close(); return; } const interval = Number(record(data.d).heartbeat_interval); if (!Number.isFinite(interval) || interval < 100 || interval > 120_000) { close(); return; }
          beat(); heartbeat = setInterval(beat, interval);
          if (this.#session && this.#sequence !== null) send({ op: 6, d: { token: this.#o.token, session_id: this.#session, seq: this.#sequence } });
          else send({ op: 2, d: { token: this.#o.token, intents: 4096, properties: { os: process.platform, browser: "mermaide", device: "mermaide" } } });
        } else if (data.op === 11) awaiting = false;
        else if (data.op === 1) send({ op: 1, d: this.#sequence });
        else if (data.op === 7) close();
        else if (data.op === 9) { if (data.d !== true) { this.#session = ""; this.#sequence = null; this.#resume = ""; } close(); }
        else if (data.op === 0 && data.t === "READY") {
          const ready = record(data.d); if (record(ready.user).id !== this.#bot || typeof ready.session_id !== "string" || ready.session_id.length > 256) { close(); return; }
          this.#session = ready.session_id; this.#resume = safeSocket(ready.resume_gateway_url, "discord").toString();
        } else if (data.op === 0 && this.#session && ["MESSAGE_CREATE", "INTERACTION_CREATE"].includes(String(data.t))) {
          const interaction = record(data.d);
          if (data.t === "INTERACTION_CREATE" && interaction.type === 3 && /^\d{1,25}$/.test(String(interaction.id)) && typeof interaction.token === "string" && /^[\w.-]{1,512}$/.test(interaction.token)) void this.#request(`interactions/${interaction.id}/${interaction.token}/callback`, { type: 6 }).catch(() => this.#o.warn?.());
          void this.#deliver(data).catch(() => this.#o.warn?.());
        }
      }, close => { hello = setTimeout(close, 15_000); }, code => { closeCode = code; });
      if ([4003, 4007, 4009].includes(closeCode)) { this.#session = ""; this.#sequence = null; this.#resume = ""; }
      if ([4004, 4010, 4011, 4012, 4013, 4014].includes(closeCode)) throw new FatalGatewayError();
    } finally { clearInterval(heartbeat); clearTimeout(hello); }
  }
  async #telegram() {
    const bot = record(await this.#request("getMe", {})); if (bot.is_bot !== true || !Number.isSafeInteger(bot.id)) throw unavailable(); this.#ready = true;
    while (!this.#o.signal.aborted && this.#o.current()) {
      const updates = await this.#request("getUpdates", { timeout: 25, limit: 1, offset: this.#o.offset(), allowed_updates: ["message", "callback_query"] });
      if (!Array.isArray(updates) || updates.length > 100) throw unavailable();
      for (const raw of updates) {
        const update = record(raw); if (!Number.isSafeInteger(update.update_id) || Number(update.update_id) < this.#o.offset()) continue;
        await this.#deliver(update); this.#check(); this.#o.saveOffset(Number(update.update_id) + 1);
        const query = record(update.callback_query); if (typeof query.id === "string" && query.id.length <= 120) await this.#request("answerCallbackQuery", { callback_query_id: query.id });
      }
      if (updates.length === 0) await this.#pause(250);
    }
  }
  async run() {
    let failures = 0;
    while (!this.#o.signal.aborted && this.#o.current()) {
      try { if (this.#o.config.kind === "slack") await this.#slack(); else if (this.#o.config.kind === "discord") await this.#discord(); else await this.#telegram(); failures = 0; }
      catch (error) { if (!this.#o.signal.aborted && this.#o.current()) { failures++; this.#o.warn?.(); } if (error instanceof FatalGatewayError) break; }
      finally { this.#ready = false; }
      if (!this.#o.signal.aborted && this.#o.current()) try { await this.#pause(Math.max(this.#cooldown - Date.now(), Math.min(60_000, 1000 * 2 ** Math.min(failures, 6)))); } catch { break; }
    }
  }
}
