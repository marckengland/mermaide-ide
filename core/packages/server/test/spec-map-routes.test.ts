import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { Engine } from "@mermaide/engine";
import { Keychain } from "@mermaide/keychain";
import { ProviderDirectory } from "@mermaide/providers";
import { createClient, SpecMapSnapshot } from "@mermaide/protocol";
import { createSpecMapService, emptySourceIdentity } from "@mermaide/specs";
import { createSessionStore, createTurnStore, migrate, openDatabase } from "@mermaide/storage";
import { openTelemetryStore } from "@mermaide/telemetry";
import { afterEach, expect, it } from "vitest";
import { memoryBackend } from "../../keychain/test/support/memory.ts";
import { createServer, listenLoopback } from "../src/index.ts";
import { testCatalog } from "./support/catalog.ts";

const token = "test-token-0123456789-abcdefghijklmnopqrstuv";
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });
async function start(withMap = true) {
  const workspace = realpathSync(mkdtempSync(path.join(tmpdir(), "mermaide-map-route-")));
  const folder = path.join(workspace, ".kiro/specs/a");
  mkdirSync(folder, { recursive: true });
  writeFileSync(path.join(folder, "requirements.md"), "# Requirements\n### Requirement 1: Map\n#### Acceptance Criteria\n1. THE map SHALL show criteria.\n");
  const db = openDatabase(":memory:"); migrate(db);
  const engine = new Engine({ sessions: createSessionStore(db), turns: createTurnStore(db) });
  const { service: catalog, egress, dir } = testCatalog();
  const secrets = new Keychain({ backend: memoryBackend() });
  const telemetry = openTelemetryStore(":memory:");
  const providers = new ProviderDirectory({ catalog: catalog.catalog, keychain: secrets, egress, env: {} });
  const specMap = createSpecMapService({ workspace, readAllowed: () => true, evidenceStore: { get: () => undefined }, currentSource: async () => emptySourceIdentity() });
  const app = createServer({ engine, token, version: "1", catalog, secrets, telemetry, providers, status: { workspace, workspaceHash: "0".repeat(32), pid: 1, startedAt: "2026-11-02T00:00:00.000Z" }, ...(withMap ? { specMap } : {}) });
  const baseUrl = `http://127.0.0.1:${await listenLoopback(app, 0)}`;
  cleanups.push(async () => { await app.close(); await engine.close(); await egress.close(); telemetry.close(); db.close(); rmSync(workspace, { force: true, recursive: true }); rmSync(dir, { force: true, recursive: true }); });
  return { baseUrl, client: createClient({ baseUrl, token }), url: `${baseUrl}/mermaide/v1/specs/a/map` };
}

it("serves a schema-checked read-only bounded map through the typed client", async () => {
  const h = await start();
  const result = await h.client.call("getSpecMap", { params: { id: "a" }, query: { criterion: "1.1", limit: 1 } });
  expect(result.ok).toBe(true);
  if (!result.ok) throw new Error(result.error.message);
  expect(SpecMapSnapshot.safeParse(result.value).success).toBe(true);
  expect(result.value.nodes).toHaveLength(1);
  expect(result.value.omitted.nodes).toBeGreaterThan(0);
  const invalid = await fetch(`${h.url}?limit=201`, { headers: { authorization: `Bearer ${token}` } });
  expect(invalid.status).toBe(400);
});
it("applies bearer, Origin, and Host checks to the map route", async () => {
  const h = await start();
  expect((await fetch(h.url)).status).toBe(401);
  expect((await fetch(h.url, { headers: { authorization: `Bearer ${token}`, origin: "https://foreign.example" } })).status).toBe(403);
  const foreignHost = await new Promise<number>((resolve, reject) => {
    const req = request(h.url, { headers: { authorization: `Bearer ${token}`, host: "foreign.example" } }, (response) => { response.resume(); resolve(response.statusCode ?? 0); });
    req.on("error", reject); req.end();
  });
  expect(foreignHost).toBe(403);
});
it("returns 503 without the map service and 404 for an unknown spec", async () => {
  const h = await start(false);
  expect(await h.client.call("getSpecMap", { params: { id: "a" }, query: {} })).toMatchObject({ ok: false, error: { status: 503 } });
  const live = await start();
  expect(await live.client.call("getSpecMap", { params: { id: "missing" }, query: {} })).toMatchObject({ ok: false, error: { status: 404 } });
});
