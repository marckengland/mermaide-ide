import { connect, createServer } from "node:net";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { Egress, startEgressProxy } from "../src/index.ts";
const cleanup: (() => Promise<void> | void)[] = [];
afterEach(async () => { for (const fn of cleanup.splice(0).reverse()) await fn(); });
async function fixture(permit: (input: { host: string; port: number; method: string }) => Promise<AbortSignal | null>) {
  let hits = 0;
  const server = createServer(socket => { hits++; socket.on("error", () => {}); socket.on("data", data => socket.write(data)); });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  cleanup.push(() => new Promise<void>(resolve => server.close(() => resolve())));
  const address = server.address(); if (!address || typeof address === "string") throw Error("No fixture listener");
  const root = mkdtempSync(join(tmpdir(), "mermaide-plugin-proxy-")); cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const egress = new Egress({ auditLog: join(root, "audit.jsonl") }); cleanup.push(() => egress.close());
  const proxy = await startEgressProxy({ egress, allow: [`127.0.0.1:${address.port}`], purpose: "sandbox:plugin-test", listen: { port: 0 }, permit });
  cleanup.push(() => proxy.close());
  const client = connect(proxy.port!, "127.0.0.1"); client.on("error", () => {}); cleanup.push(() => { client.destroy(); });
  let received = ""; client.on("data", chunk => received += chunk.toString());
  await new Promise<void>(resolve => client.once("connect", resolve));
  client.write(`CONNECT 127.0.0.1:${address.port} HTTP/1.1\r\nHost: fixture\r\n\r\n`);
  return { client, port: address.port, received: () => received, hits: () => hits };
}
async function until(check: () => boolean) { for (let n = 0; n < 100; n++) { if (check()) return; await new Promise(resolve => setTimeout(resolve, 10)); } throw Error("Fixture did not reach its condition"); }
it("denies an unpermitted plugin request before opening the upstream connection", async () => {
  const f = await fixture(async () => null); await until(() => f.received().includes("HTTP/1.1"));
  expect(f.received()).toContain("403 Forbidden"); expect(f.hits()).toBe(0);
});
it("refuses a permit aborted while authorization was awaiting", async () => {
  const controller = new AbortController();
  const f = await fixture(async () => { await Promise.resolve(); controller.abort(); return controller.signal; });
  await until(() => f.client.destroyed || f.received().includes("HTTP/1.1"));
  expect(f.received()).not.toContain("200 Connection Established"); expect(f.hits()).toBe(0);
});
it("revokes an established plugin tunnel when its invocation ends", async () => {
  const controller = new AbortController(); let destination: unknown;
  const f = await fixture(async input => { destination = input; return controller.signal; });
  await until(() => f.received().includes("200 Connection Established"));
  f.client.write("plugin-ping"); await until(() => f.received().includes("plugin-ping"));
  expect(destination).toEqual({ host: "127.0.0.1", port: f.port, method: "CONNECT" });
  controller.abort(); await until(() => f.client.destroyed);
  expect(f.hits()).toBe(1);
});
