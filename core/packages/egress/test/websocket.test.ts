import { afterEach, expect, it } from "vitest";
import { createServer } from "node:http";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Agent } from "undici";
import { Egress } from "../src/egress.ts";

const cleanup: (() => Promise<void> | void)[] = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });
it("audits WebSocket admission without secrets and refuses disallowed hosts before connecting", async () => {
  const root = mkdtempSync(join(tmpdir(), "egress-ws-")); cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const egress = new Egress({ auditLog: join(root, "audit"), localOnly: true, dispatcher: new Agent() }); cleanup.push(() => egress.close());
  expect(() => egress.webSocket("wss://example.com/socket?token=canary", { purpose: "messaging:slack", signal: new AbortController().signal })).toThrow(/blocked/);
  const audit = readFileSync(join(root, "audit"), "utf8"); expect(audit).toContain('"outcome":"blocked"'); expect(audit).not.toContain("canary");
});
it("cancels an admitted WebSocket on owner shutdown", async () => {
  const server = createServer(); let upgraded = 0;
  server.on("upgrade", (req, socket) => { upgraded++; const key = createHash("sha1").update(String(req.headers["sec-websocket-key"]) + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64"); socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${key}\r\n\r\n`); socket.on("data", () => {}); socket.on("error", () => {}); cleanup.push(() => { socket.destroy(); }); });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve)); cleanup.unshift(() => new Promise<void>(resolve => server.close(() => resolve())));
  const root = mkdtempSync(join(tmpdir(), "egress-ws-")); cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const egress = new Egress({ auditLog: join(root, "audit"), dispatcher: new Agent() }); cleanup.push(() => egress.close());
  const port = (server.address() as { port: number }).port, owner = new AbortController();
  const ws = egress.webSocket(`ws://127.0.0.1:${port}/?secret=canary`, { purpose: "messaging:discord", signal: owner.signal });
  await new Promise<void>((resolve, reject) => { ws.addEventListener("open", () => resolve(), { once: true }); ws.addEventListener("error", () => reject(new Error("Handshake failed")), { once: true }); });
  expect(upgraded).toBe(1); expect(readFileSync(join(root, "audit"), "utf8")).toContain('"status":101');
  const closed = new Promise<void>(resolve => ws.addEventListener("close", () => resolve(), { once: true })); owner.abort(); await closed;
  const audit = readFileSync(join(root, "audit"), "utf8"); expect(audit).toContain('"purpose":"messaging:discord"'); expect(audit).not.toContain("canary");
});

it("cuts a live non-loopback WebSocket when local-only is enabled", async () => {
  const server = createServer(); const sockets = new Set<import("node:stream").Duplex>();
  server.on("upgrade", (req, socket) => { sockets.add(socket); const key = createHash("sha1").update(String(req.headers["sec-websocket-key"]) + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64"); socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${key}\r\n\r\n`); socket.on("data", () => {}); socket.on("error", () => {}); });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve)); cleanup.push(async () => { for (const s of sockets) s.destroy(); await new Promise<void>(resolve => server.close(() => resolve())); });
  const root = mkdtempSync(join(tmpdir(), "egress-mode-ws-")); cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const egress = new Egress({ auditLog: join(root, "audit"), dispatcher: new Agent({ connect: { lookup: (_host, _options, callback) => callback(null, [{ address: "127.0.0.1", family: 4 }]) } }) }); cleanup.push(() => egress.close());
  const port = (server.address() as { port: number }).port, ws = egress.webSocket(`ws://surface.invalid:${port}/socket`, { purpose: "messaging:slack", signal: new AbortController().signal });
  await new Promise<void>((resolve, reject) => { ws.addEventListener("open", () => resolve(), { once: true }); ws.addEventListener("error", () => reject(new Error("Upgrade failed")), { once: true }); });
  const ended = new Promise<void>(resolve => ws.addEventListener("close", () => resolve(), { once: true })); expect(egress.setNetworkMode({ localOnly: true, allowHosts: [] }).cut).toBe(1); await ended;
  expect(readFileSync(join(root, "audit"), "utf8")).toContain('"outcome":"blocked"');
});

it("does not retain a connection lease when WebSocket construction refuses a fragment", async () => {
  const root = mkdtempSync(join(tmpdir(), "egress-ws-invalid-")); cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const egress = new Egress({ auditLog: join(root, "audit"), dispatcher: new Agent() }); cleanup.push(() => egress.close());
  expect(() => egress.webSocket("wss://example.com/socket#invalid", { purpose: "messaging:slack", signal: new AbortController().signal })).toThrow();
  expect(egress.setNetworkMode({ localOnly: true, allowHosts: [] }).cut).toBe(0);
});
