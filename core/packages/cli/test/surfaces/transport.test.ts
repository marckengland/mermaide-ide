import { afterEach, expect, it } from "vitest";
import { SurfaceTransport } from "../../src/surfaces/transport.ts";
import { SurfaceConfig } from "../../src/surfaces/store.ts";
import type { SurfaceInput } from "../../src/surfaces/codecs.ts";
import type { Egress } from "@mermaide/egress";

const pending: Promise<void>[] = [], owners: AbortController[] = [];
afterEach(async () => { for (const owner of owners.splice(0)) owner.abort(); await Promise.allSettled(pending.splice(0)); });
class Socket extends EventTarget {
  readyState = 1; readonly sent: unknown[] = [];
  send(text: string) { this.sent.push(JSON.parse(text)); }
  close(code = 1000) { if (this.readyState === 3) return; this.readyState = 3; const event = new Event("close"); Object.assign(event, { code }); this.dispatchEvent(event); }
  message(data: unknown) { const event = new Event("message"); Object.assign(event, { data: JSON.stringify(data) }); this.dispatchEvent(event); }
}
async function until(check: () => boolean) { const end = Date.now() + 2000; while (!check() && Date.now() < end) await new Promise(resolve => setTimeout(resolve, 5)); expect(check()).toBe(true); }
function fixture(kind: "slack" | "discord" | "telegram") {
  const owner = new AbortController(); owners.push(owner); const socket = new Socket(), inputs: SurfaceInput[] = [], requests: { url: URL; body: Record<string, unknown>; headers: Headers }[] = [];
  let updates = 0, allowed = true, offset = 0;
  const sockets = [socket]; let opened = 0;
  let reply: ((url: URL) => Response | undefined) | undefined;
  const config = SurfaceConfig.parse({ kind, id: "a".repeat(32), users: [kind === "slack" ? "U12345" : "123"], tokenRef: "messaging:bot", ...(kind === "slack" ? { appTokenRef: "messaging:app" } : {}) });
  const network: Pick<Egress, "fetch" | "webSocket"> = {
    async fetch(url, init) {
      requests.push({ url: new URL(url), body: JSON.parse(String(init.body ?? "{}")), headers: new Headers(init.headers) });
      const override = reply?.(new URL(url)); if (override) return override;
      const path = new URL(url).pathname;
      let data: unknown = { ok: true, result: true };
      if (path.endsWith("auth.test")) data = { ok: true, team_id: "T12345", user_id: "UBOT123", bot_id: "B12345" };
      else if (path.endsWith("apps.connections.open")) data = { ok: true, url: "wss://wss.slack.com/link/?ticket=secret-ticket" };
      else if (path.endsWith("users/@me")) data = { id: "999", bot: true };
      else if (path.endsWith("gateway/bot")) data = { url: "wss://gateway.discord.gg", session_start_limit: { remaining: 20 } };
      else if (path.endsWith("channels/456")) data = { id: "456", type: 1, recipients: [{ id: "123" }] };
      else if (path.endsWith("getMe")) data = { ok: true, result: { id: 999, is_bot: true } };
      else if (path.endsWith("getUpdates")) { updates++; if (updates === 1) data = { ok: true, result: [{ update_id: 7, message: { date: Math.floor(Date.now() / 1000), from: { id: 123, is_bot: false }, chat: { id: 123, type: "private" }, text: "new inspect" } }] }; else await new Promise<void>(resolve => { if (init.signal?.aborted) resolve(); else init.signal?.addEventListener("abort", () => resolve(), { once: true }); }); }
      return new Response(JSON.stringify(data));
    },
    webSocket(_url, options) { const live = opened++ === 0 ? socket : new Socket(); if (live !== socket) sockets.push(live); options.signal.addEventListener("abort", () => live.close(), { once: true }); queueMicrotask(() => live.dispatchEvent(new Event("open"))); return live as unknown as ReturnType<Egress["webSocket"]>; },
  };
  const transport = new SurfaceTransport({ config, token: "bot-canary", appToken: "app-canary", signal: owner.signal, network, current: () => allowed, receive: input => { inputs.push(input); return Promise.resolve(); }, offset: () => offset, saveOffset: value => { offset = value; } });
  return { transport, owner, get socket() { return sockets.at(-1)!; }, inputs, requests, reply: (fn: typeof reply) => { reply = fn; }, revoke: () => { allowed = false; }, start: () => { const run = transport.run(); pending.push(run); return run; }, offset: () => offset };
}

it("authenticates Slack Socket Mode, checks workspace identity, and acknowledges envelopes", async () => {
  const f = fixture("slack"); f.start(); await until(() => f.requests.some(r => r.url.pathname.endsWith("apps.connections.open")));
  await new Promise(resolve => setTimeout(resolve, 5));
  const event = { type: "events_api", envelope_id: "env1", payload: { team_id: "T12345", event_id: "Ev1", event_time: Math.floor(Date.now() / 1000), event: { type: "message", channel_type: "im", channel: "D12345", user: "U12345", text: "new inspect" } } };
  f.socket.message(event); await until(() => f.inputs.length === 1); expect(f.socket.sent).toContainEqual({ envelope_id: "env1" });
  f.socket.message({ ...event, envelope_id: "env2", payload: { ...event.payload, team_id: "TOTHER" } }); expect(f.inputs).toHaveLength(1);
  await f.transport.send("D12345", { text: "Result" }); expect(f.requests.at(-1)!.headers.get("authorization")).toBe("Bearer bot-canary");
  expect(f.requests.find(r => r.url.pathname.endsWith("apps.connections.open"))!.headers.get("authorization")).toBe("Bearer app-canary");
  f.revoke(); await expect(f.transport.send("D12345", { text: "revoked" })).rejects.toThrow();
});

it("honors provider backpressure without repeating an uncertain send or exposing error bodies", async () => {
  const f = fixture("slack"); f.start(); await until(() => f.requests.some(r => r.url.pathname.endsWith("apps.connections.open"))); await new Promise(resolve => setTimeout(resolve, 5));
  f.reply(url => url.pathname.endsWith("chat.postMessage") ? new Response(JSON.stringify({ ok: false, error: "secret-provider-body" }), { status: 429, headers: { "retry-after": "60" } }) : undefined);
  await expect(f.transport.send("D12345", { text: "Result" })).rejects.toThrow(/Messaging provider is unavailable/);
  const count = f.requests.length; await expect(f.transport.send("D12345", { text: "Result" })).rejects.toThrow(/Messaging provider is unavailable/); expect(f.requests).toHaveLength(count);
});

it.each([4007, 4009])("identifies a fresh Discord session after non-resumable close %i and receives another message", async code => {
  const f = fixture("discord"); f.start(); await until(() => f.requests.some(r => r.url.pathname.endsWith("gateway/bot"))); await new Promise(resolve => setTimeout(resolve, 5));
  const first = f.socket; first.message({ op: 10, d: { heartbeat_interval: 1000 } }); first.message({ op: 11 }); first.message({ op: 0, t: "READY", s: 10, d: { session_id: "expired", resume_gateway_url: "wss://gateway.discord.gg", user: { id: "999" } } }); first.close(code);
  await until(() => f.socket !== first); await new Promise(resolve => setTimeout(resolve, 5)); f.socket.message({ op: 10, d: { heartbeat_interval: 1000 } });
  expect(f.socket.sent.some(p => (p as { op: number }).op === 2)).toBe(true); expect(f.socket.sent.some(p => (p as { op: number }).op === 6)).toBe(false);
  f.socket.message({ op: 11 }); f.socket.message({ op: 0, t: "READY", s: 1, d: { session_id: "fresh", resume_gateway_url: "wss://gateway.discord.gg", user: { id: "999" } } });
  f.socket.message({ op: 0, t: "MESSAGE_CREATE", s: 2, d: { id: "557", channel_id: "456", author: { id: "123", bot: false }, timestamp: new Date().toISOString(), content: "status" } }); await until(() => f.inputs.length === 1);
});

it.each([4004, 4010, 4011, 4012, 4013, 4014])("stops automatic reconnection after fatal Discord close %i", async code => {
  const f = fixture("discord"); let finished = false; void f.start().then(() => { finished = true; });
  await until(() => f.requests.some(r => r.url.pathname.endsWith("gateway/bot"))); await new Promise(resolve => setTimeout(resolve, 5)); f.socket.close(code); await until(() => finished);
  expect(f.requests.filter(r => r.url.pathname.endsWith("gateway/bot"))).toHaveLength(1);
});

it("identifies Discord DMs only, validates the private recipient and acknowledges button interactions", async () => {
  const f = fixture("discord"); f.start(); await until(() => f.requests.some(r => r.url.pathname.endsWith("gateway/bot"))); await new Promise(resolve => setTimeout(resolve, 5));
  f.socket.message({ op: 10, d: { heartbeat_interval: 1000 } });
  expect(f.socket.sent).toContainEqual({ op: 2, d: { token: "bot-canary", intents: 4096, properties: { os: process.platform, browser: "mermaide", device: "mermaide" } } });
  f.socket.message({ op: 0, t: "READY", s: 1, d: { session_id: "gateway-session", resume_gateway_url: "wss://gateway.discord.gg", user: { id: "999" } } });
  f.socket.message({ op: 0, t: "MESSAGE_CREATE", s: 2, d: { id: "555", channel_id: "456", author: { id: "123", bot: false }, timestamp: new Date().toISOString(), content: "new inspect" } });
  await until(() => f.inputs.length === 1); expect(f.requests.some(r => r.url.pathname.endsWith("channels/456"))).toBe(true);
  f.socket.message({ op: 0, t: "INTERACTION_CREATE", s: 3, d: { id: "556", type: 3, token: "interaction-canary", channel_id: "456", user: { id: "123", bot: false }, data: { custom_id: "a".repeat(32) } } });
  await until(() => f.inputs.length === 2); expect(f.requests.find(r => r.url.pathname.includes("/interactions/556/"))!.body).toEqual({ type: 6 });
  expect(f.socket.sent).toContainEqual({ op: 1, d: null }); f.socket.message({ op: 11 });
});

it("polls Telegram with durable offsets and sends plaintext keyboards without recording a bot token", async () => {
  const f = fixture("telegram"); f.start(); await until(() => f.inputs.length === 1 && f.offset() === 8);
  expect(f.requests.find(r => r.url.pathname.endsWith("getUpdates"))!.body).toMatchObject({ timeout: 25, offset: 0, allowed_updates: ["message", "callback_query"] });
  expect(f.requests.find(r => r.url.pathname.endsWith("getUpdates"))!.body.limit).toBe(1);
  await f.transport.send("123", { text: "Result", buttons: [{ id: "b".repeat(32), label: "Allow" }] });
  expect(f.requests.at(-1)!.body).toMatchObject({ chat_id: "123", reply_markup: { inline_keyboard: [[{ callback_data: "b".repeat(32) }]] } });
  expect(f.requests.at(-1)!.url.origin).toBe("https://api.telegram.org");
});
