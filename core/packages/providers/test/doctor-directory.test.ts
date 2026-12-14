import { afterEach, expect, it } from "vitest";
import { createServer, type ServerResponse } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Catalog } from "@mermaide/catalog";
import { Keychain } from "@mermaide/keychain";
import { Egress } from "@mermaide/egress";
import { ProviderDirectory } from "../src/directory.ts";
import { memoryBackend } from "../../keychain/test/support/memory.ts";
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
async function fixture(reply: (path: string, response: ServerResponse) => void) {
  const seen: string[] = [], root = mkdtempSync(join(tmpdir(), "mermaide-doctor-provider-"));
  const server = createServer((request, response) => { seen.push(request.method + " " + request.url); reply(request.url!, response); });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const egress = new Egress({ auditLog: join(root, "audit.jsonl"), proxy: { noProxy: "127.0.0.1" } });
  cleanups.push(async () => { server.closeAllConnections(); await egress.close(); await new Promise<void>(resolve => server.close(() => resolve())); rmSync(root, { recursive: true, force: true }); });
  const port = (server.address() as import("node:net").AddressInfo).port;
  const catalog = new Catalog({ bundled: { version: 1, providers: { fixture: { sdk: "openai-compatible", local: true, api: `http://127.0.0.1:${port}/v1` } }, models: {} } });
  return { directory: new ProviderDirectory({ catalog, keychain: new Keychain({ backend: memoryBackend() }), egress, env: {} }), seen };
}
it("bounds diagnostic model-list bodies without inference", async () => {
  const h = await fixture((_path, response) => response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ data: Array.from({ length: 100 }, (_, n) => ({ id: `model-${n}` })) })));
  const report = await h.directory.check("fixture", { signal: new AbortController().signal, maxBytes: 128 });
  expect(report.ok && report.value).toMatchObject({ status: "failed", reason: "bad_response" }); expect(h.seen).toEqual(["GET /v1/models"]);
});
it("refuses redirects rather than entering another endpoint", async () => {
  const h = await fixture((path, response) => path === "/v1/models" ? response.writeHead(302, { location: "/other" }).end() : response.writeHead(200).end('{"data":[]}'));
  const report = await h.directory.check("fixture", { signal: new AbortController().signal, maxBytes: 1024 });
  expect(report.ok && report.value).toMatchObject({ status: "failed", reason: "unreachable" }); expect(h.seen).toEqual(["GET /v1/models"]);
});
it("cancels a pending diagnostic body read", async () => {
  let started!: () => void; const receiving = new Promise<void>(resolve => { started = resolve; });
  const h = await fixture((_path, response) => { response.writeHead(200); response.write('{"data":['); started(); });
  const controller = new AbortController(); let settled = false;
  const pending = h.directory.check("fixture", { signal: controller.signal, maxBytes: 1024 }).finally(() => { settled = true; });
  void pending.catch(() => {}); await receiving; controller.abort();
  await new Promise(resolve => setTimeout(resolve, 30)); expect(settled).toBe(true); expect(h.seen).toEqual(["GET /v1/models"]);
});
