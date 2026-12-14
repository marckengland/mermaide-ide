import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MockAgent } from "undici";
import { afterEach, expect, it } from "vitest";
import { Egress, egressPrivacy, readOpenVsxMetadata } from "@mermaide/egress";
import { Engine } from "@mermaide/engine";
import { Keychain } from "@mermaide/keychain";
import { createClient } from "@mermaide/protocol";
import { ProviderDirectory } from "@mermaide/providers";
import { createSessionStore, createTurnStore, migrate, openDatabase } from "@mermaide/storage";
import { openTelemetryStore } from "@mermaide/telemetry";
import { memoryBackend } from "../../keychain/test/support/memory.ts";
import { ScriptedModel } from "../../engine/test/support/scripted.ts";
import { createServer, listenLoopback } from "../src/index.ts";
import { testCatalog } from "./support/catalog.ts";
const TOKEN = "test-token-0123456789-abcdefghijklmnopqrstuv", ORIGIN = "vscode-webview://allowed";
const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });
async function start(withReader = true) {
  const dir = mkdtempSync(join(tmpdir(), "mermaide-registry-route-"));
  const db = openDatabase(":memory:"); migrate(db);
  const engine = new Engine({ sessions: createSessionStore(db), turns: createTurnStore(db), model: new ScriptedModel([]) });
  const telemetry = openTelemetryStore(":memory:"), keychain = new Keychain({ backend: memoryBackend() });
  const catalog = testCatalog();
  const dispatcher = new MockAgent(); dispatcher.disableNetConnect();
  const network = new Egress({ auditLog: join(dir, "audit.jsonl"), dispatcher });
  const providers = new ProviderDirectory({ catalog: catalog.service.catalog, keychain, egress: catalog.egress, env: {} });
  const app = createServer({ engine, version: "1.2.3", token: TOKEN, allowedOrigins: [ORIGIN], status: { pid: 1, workspace: dir, workspaceHash: "0".repeat(32), startedAt: "2026-10-01T12:00:00.000Z" }, secrets: keychain, catalog: catalog.service, telemetry, providers, privacy: egressPrivacy(network), ...(withReader ? { openVsxMetadata: (namespace: string, extension?: string) => readOpenVsxMetadata(network, namespace, extension) } : {}) });
  const base = `http://127.0.0.1:${await listenLoopback(app, 0)}`;
  cleanup.push(async () => { await app.close(); await engine.close(); await network.close(); await catalog.egress.close(); telemetry.close(); db.close(); rmSync(dir, { recursive: true, force: true }); rmSync(catalog.dir, { recursive: true, force: true }); });
  return { base, remote: dispatcher.get("https://open-vsx.org"), client: createClient({ baseUrl: base, token: TOKEN }) };
}
it("serves audited metadata to the host and obeys Core-only local mode changes", async () => {
  const f = await start(); f.remote.intercept({ path: "/api/safe/editor", method: "GET" }).reply(200, '{"name":"editor"}');
  expect(await f.client.call("getOpenVsxMetadata", { params: { namespace: "safe" }, query: { extension: "editor" } })).toEqual({ ok: true, value: { name: "editor" } });
  expect(await f.client.call("getEgressLog", { query: {} })).toMatchObject({ ok: true, value: { records: [{ host: "open-vsx.org", purpose: "registry", outcome: "ok" }] } });
  expect(await f.client.call("putNetworkMode", { body: { localOnly: true, allowHosts: ["open-vsx.org"] } })).toMatchObject({ ok: true });
  expect(await f.client.call("getOpenVsxMetadata", { params: { namespace: "safe" }, query: {} })).toMatchObject({ ok: false, error: { status: 503 } });
  expect(await f.client.call("getEgressLog", { query: { outcome: "blocked" } })).toMatchObject({ ok: true, value: { records: [{ host: "open-vsx.org", purpose: "registry", outcome: "blocked" }] } });
});
it("refuses missing auth, browser/webview origins, malformed names and arbitrary URL parameters", async () => {
  const f = await start(), endpoint = `${f.base}/mermaide/v1/registry/open-vsx/safe`;
  expect((await fetch(endpoint)).status).toBe(401);
  expect((await fetch(endpoint, { headers: { authorization: `Bearer ${TOKEN}`, origin: ORIGIN } })).status).toBe(403);
  expect((await fetch(`${endpoint}?url=https://evil.invalid`, { headers: { authorization: `Bearer ${TOKEN}` } })).status).toBe(400);
  expect((await fetch(`${endpoint}?extension=..%2Fother`, { headers: { authorization: `Bearer ${TOKEN}` } })).status).toBe(400);
  expect((await fetch(`${f.base}/mermaide/v1/registry/open-vsx/bad%3Fname`, { headers: { authorization: `Bearer ${TOKEN}` } })).status).toBe(404);
});
it("reports unavailable when the host did not supply the fixed registry operation", async () => {
  const f = await start(false);
  expect(await f.client.call("getOpenVsxMetadata", { params: { namespace: "safe" }, query: {} })).toMatchObject({ ok: false, error: { status: 503 } });
});
