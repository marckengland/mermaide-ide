import { createServer, type ServerResponse } from "node:http";
import { createHash } from "node:crypto";
import type { Duplex } from "node:stream";
import type { Egress } from "@mermaide/egress";
import type { SurfaceKind } from "../../src/surfaces/store.ts";

/** Disposable HTTP/WebSocket wire peer: no SDK, credentials or external network. */
export async function botPeer(kind: SurfaceKind, egress: Egress) {
  const messages: Record<string, unknown>[] = [], requests: string[] = [], gatewayOps: number[] = [], sockets = new Set<Duplex>(), updates: Record<string, unknown>[] = [];
  let socket: Duplex | undefined, pending: ServerResponse | undefined, ordinal = 0, connections = 0;
  const respond = (res: ServerResponse, data: unknown) => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify(data)); };
  const server = createServer(async (req, res) => {
    let body = ""; for await (const chunk of req) body += String(chunk); const data = body ? JSON.parse(body) as Record<string, unknown> : {};
    const path = req.url!; requests.push(path.replace(/bot[^/]+/, "bot[redacted]"));
    if (path.endsWith("auth.test")) respond(res, { ok: true, team_id: "T12345", bot_id: "B12345" });
    else if (path.endsWith("apps.connections.open")) respond(res, { ok: true, url: "wss://wss.slack.com/link/?ticket=fixture" });
    else if (path.endsWith("users/@me")) respond(res, { id: "999", bot: true });
    else if (path.endsWith("gateway/bot")) respond(res, { url: "wss://gateway.discord.gg", session_start_limit: { remaining: 20 } });
    else if (/channels\/\d+$/.test(path)) respond(res, { id: path.split("/").at(-1), type: 1, recipients: [{ id: "123" }] });
    else if (path.endsWith("getMe")) respond(res, { ok: true, result: { id: 999, is_bot: true } });
    else if (path.endsWith("getUpdates")) {
      const ready = updates.filter(u => Number(u.update_id) >= Number(data.offset));
      if (ready.length) respond(res, { ok: true, result: ready }); else { pending = res; res.on("close", () => { if (pending === res) pending = undefined; }); }
    } else if (path.endsWith("/callback")) { res.writeHead(204); res.end(); }
    else { if (path.endsWith("sendMessage") || path.endsWith("chat.postMessage") || path.endsWith("/messages")) messages.push(data); respond(res, kind === "discord" ? { id: String(++ordinal), channel_id: "456" } : { ok: true, result: { message_id: ++ordinal } }); }
  });
  const write = (data: unknown, target = socket) => {
    if (!target || target.destroyed) return; const bytes = Buffer.from(JSON.stringify(data));
    const header = bytes.length < 126 ? Buffer.from([0x81, bytes.length]) : Buffer.from([0x81, 126, bytes.length >> 8, bytes.length & 255]); target.write(Buffer.concat([header, bytes]));
  };
  server.on("upgrade", (req, stream) => {
    socket = stream; sockets.add(stream); connections++;
    stream.on("error", () => {}); stream.on("close", () => sockets.delete(stream));
    const accept = createHash("sha1").update(String(req.headers["sec-websocket-key"]) + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
    stream.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    let buffer = Buffer.alloc(0);
    stream.on("data", chunk => {
      buffer = Buffer.concat([buffer, chunk]);
      while (buffer.length >= 2) {
        const opcode = buffer[0]! & 15; let size = buffer[1]! & 127, offset = 2;
        if (size === 127) { stream.destroy(); return; } if (size === 126) { if (buffer.length < 4) return; size = buffer.readUInt16BE(2); offset = 4; }
        const masked = !!(buffer[1]! & 128), start = offset + (masked ? 4 : 0); if (buffer.length < start + size) return;
        const bytes = Buffer.from(buffer.subarray(start, start + size)); if (masked) for (let i = 0; i < bytes.length; i++) bytes[i] = bytes[i]! ^ buffer[offset + i % 4]!;
        buffer = buffer.subarray(start + size); if (opcode === 8) { stream.end(Buffer.from([0x88, 0])); return; } if (opcode !== 1) continue;
        const data = JSON.parse(bytes.toString("utf8"));
        if (typeof data.op === "number") gatewayOps.push(data.op);
        if (data.op === 1) write({ op: 11 }, stream);
        if (data.op === 2) write({ op: 0, t: "READY", s: 1, d: { user: { id: "999" }, session_id: "fixture-session", resume_gateway_url: "wss://gateway.discord.gg" } }, stream);
        if (data.op === 6) write({ op: 0, t: "RESUMED", s: 1, d: {} }, stream);
      }
    });
    write(kind === "discord" ? { op: 10, d: { heartbeat_interval: 1000 } } : { type: "hello" }, stream);
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve)); const port = (server.address() as { port: number }).port;
  const network: Pick<Egress, "fetch" | "webSocket"> = { fetch: (url, request) => { const original = new URL(url); return egress.fetch(`http://127.0.0.1:${port}${original.pathname}${original.search}`, request); }, webSocket: (_url, options) => egress.webSocket(`ws://127.0.0.1:${port}/socket`, options) };
  const user = kind === "slack" ? "U12345" : "123", room = kind === "slack" ? "D12345" : kind === "telegram" ? "123" : "456";
  function emit(text: string, action?: string, outsider = false) {
    const id = ++ordinal, from = outsider ? kind === "slack" ? "U99999" : "888" : user;
    if (kind === "telegram") {
      const message = { message_id: id, date: Math.floor(Date.now() / 1000), from: { id: Number(from), is_bot: false }, chat: { id: Number(from), type: "private" }, text };
      updates.push({ update_id: id, ...(action ? { callback_query: { id: String(id), from: message.from, message: { ...message, chat: { id: Number(room), type: "private" } }, data: action } } : { message }) });
      if (pending) { const res = pending; pending = undefined; respond(res, { ok: true, result: updates.slice(-1) }); }
    } else if (kind === "slack") write(action ? { type: "interactive", envelope_id: "env-" + id, payload: { type: "block_actions", team: { id: "T12345" }, user: { id: from }, channel: { id: room }, actions: [{ value: action, action_ts: String(Date.now() / 1000) }] } } : { type: "events_api", envelope_id: "env-" + id, payload: { team_id: "T12345", event_id: "Ev" + id, event_time: Math.floor(Date.now() / 1000), event: { type: "message", channel_type: "im", channel: room, user: from, text } } });
    else write({ op: 0, t: action ? "INTERACTION_CREATE" : "MESSAGE_CREATE", s: id + 1, d: { id: String(id), channel_id: room, ...(action ? { type: 3, token: "fixture-interaction", user: { id: from, bot: false }, data: { custom_id: action } } : { author: { id: from, bot: false }, timestamp: new Date().toISOString(), content: text }) } });
  }
  return { network, messages, requests, gatewayOps, user, room, emit, connections: () => connections, disconnect: () => socket?.destroy(), ready: () => kind === "telegram" ? !!pending : !!socket && !socket.destroyed,
    async close() { pending?.end(); for (const client of sockets) client.destroy(); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); } };
}
