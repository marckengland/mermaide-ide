// Task 4.9: the Privacy page's routes — `GET /mermaide/v1/egress/log` over a real Egress audit
// log, and `GET`/`PUT /mermaide/v1/network` changing local-only mode live — through the Host,
// Origin, and token checks. Without the port they answer 503.
import { appendFileSync, mkdtempSync, rmSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { Egress, EgressBlockedError, egressPrivacy, type EgressRecord } from "@mermaide/egress";
import { Engine } from "@mermaide/engine";
import { Keychain } from "@mermaide/keychain";
import { createClient, routes } from "@mermaide/protocol";
import { ProviderDirectory } from "@mermaide/providers";
import { createSessionStore, createTurnStore, migrate, openDatabase } from "@mermaide/storage";
import { openTelemetryStore } from "@mermaide/telemetry";
import { afterEach, describe, expect, it } from "vitest";
import { memoryBackend } from "../../keychain/test/support/memory.ts";
import { ScriptedModel } from "../../engine/test/support/scripted.ts";
import { createServer, listenLoopback } from "../src/index.ts";
import { testCatalog } from "./support/catalog.ts";

const TOKEN = "test-token-0123456789-abcdefghijklmnopqrstuv";
const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function start(withPrivacy = true): Promise<{ readonly base: string; readonly egress: Egress; readonly auditLog: string; readonly changes: { localOnly: boolean; cut: number }[] }> {
  const dir = mkdtempSync(path.join(tmpdir(), "mermaide-privacy-route-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const auditLog = path.join(dir, "audit", "egress.jsonl");
  const egress = new Egress({ auditLog });
  const changes: { localOnly: boolean; cut: number }[] = [];
  const db = openDatabase(":memory:");
  migrate(db);
  const { service: catalog, egress: catalogEgress, dir: catalogDir } = testCatalog();
  cleanups.push(() => rmSync(catalogDir, { recursive: true, force: true }));
  const engine = new Engine({ sessions: createSessionStore(db), turns: createTurnStore(db), model: new ScriptedModel([]) });
  const telemetry = openTelemetryStore(":memory:");
  const keychain = new Keychain({ backend: memoryBackend() });
  const providers = new ProviderDirectory({ catalog: catalog.catalog, keychain, egress: catalogEgress, env: {} });
  const app = createServer({
    engine,
    version: "1.2.3",
    token: TOKEN,
    status: { pid: 1, workspace: dir, workspaceHash: "0".repeat(32), startedAt: "2026-10-01T12:00:00.000Z" },
    secrets: keychain,
    catalog,
    telemetry,
    providers,
    ...(withPrivacy ? { privacy: egressPrivacy(egress, { onModeChange: (mode, cut) => changes.push({ localOnly: mode.localOnly, cut }) }) } : {}),
  });
  const base = `http://127.0.0.1:${await listenLoopback(app, 0)}`;
  cleanups.push(async () => {
    await app.close();
    await engine.close();
    await egress.close();
    await catalogEgress.close();
    telemetry.close();
    db.close();
  });
  return { base, egress, auditLog, changes };
}

const T0 = Date.parse("2026-10-01T00:00:00.000Z");
const entry = (index: number, overrides: Partial<EgressRecord> = {}): EgressRecord => ({
  at: new Date(T0 + index * 60_000).toISOString(),
  host: "api.anthropic.com",
  method: "POST",
  purpose: "model:anthropic",
  sessionId: "ses_a",
  status: 200,
  bytesOut: 10,
  bytesIn: 20,
  durationMs: 5,
  outcome: "ok",
  ...overrides,
});

/** A raw request with chosen headers, for the Host/Origin/token checks. */
const raw = (url: string, method: string, headers: Readonly<Record<string, string>>, body?: string) =>
  new Promise<number>((resolve, reject) => {
    const request = httpRequest(url, { method, headers: { ...(body === undefined ? {} : { "content-type": "application/json" }), ...headers } }, (response) => {
      response.resume();
      resolve(response.statusCode ?? 0);
    });
    request.on("error", reject);
    request.end(body);
  });

describe("GET /mermaide/v1/egress/log", () => {
  it("pages the audit log with filters and a per-host summary", async () => {
    const { base, auditLog } = await start();
    appendFileSync(
      auditLog,
      [entry(0), entry(1, { host: "api.github.com", purpose: "mcp:github" }), entry(2, { outcome: "blocked", status: null }), entry(3, { host: "registry.npmjs.org:443", purpose: "sandbox:shell", sessionId: "ses_b" })].map((line) => `${JSON.stringify(line)}\n`).join("") + "garbage\n",
    );
    const client = createClient({ baseUrl: base, token: TOKEN });
    const first = await client.call("getEgressLog", { query: { limit: 2 } });
    expect(first).toMatchObject({ ok: true, value: { records: [{ host: "registry.npmjs.org:443" }, { outcome: "blocked" }], malformed: 1, summaryComplete: true } });
    if (!first.ok) throw new Error(first.error.message);
    expect(first.value.summary).toEqual([
      expect.objectContaining({ host: "registry.npmjs.org:443", purpose: "sandbox:shell", requests: 1 }),
      expect.objectContaining({ host: "api.anthropic.com", purpose: "model:anthropic", requests: 2, blocked: 1, bytesIn: 40, lastAt: entry(2).at }),
      expect.objectContaining({ host: "api.github.com", purpose: "mcp:github", requests: 1 }),
    ]);
    const second = await client.call("getEgressLog", { query: { limit: 2, cursor: first.value.nextCursor ?? 0, summary: "false" } });
    expect(second).toMatchObject({ ok: true, value: { records: [{ purpose: "mcp:github" }, { at: entry(0).at }], nextCursor: null, summary: null } });
    expect(await client.call("getEgressLog", { query: { purpose: "mcp" } })).toMatchObject({ ok: true, value: { records: [{ host: "api.github.com" }] } });
    expect(await client.call("getEgressLog", { query: { session: "ses_b", outcome: "ok" } })).toMatchObject({ ok: true, value: { records: [{ purpose: "sandbox:shell" }] } });
    expect(await client.call("getEgressLog", { query: { host: "registry.npmjs.org" } })).toMatchObject({ ok: true, value: { records: [{ sessionId: "ses_b" }] } });
    const window = await client.call("getEgressLog", { query: { from: entry(1).at, to: entry(3).at } });
    expect(window.ok && window.value.records.map((record) => record.at)).toEqual([entry(2).at, entry(1).at]);
  });

  it("records what the Core's own requests send, and answers 400 for a bad query and 503 without the port", async () => {
    const { base, egress } = await start();
    await expect(egress.fetch("http://127.0.0.1:1/", { purpose: "web", sessionId: "ses_x" })).rejects.toThrow();
    const client = createClient({ baseUrl: base, token: TOKEN });
    expect(await client.call("getEgressLog", { query: {} })).toMatchObject({ ok: true, value: { records: [{ host: "127.0.0.1:1", purpose: "web", sessionId: "ses_x", outcome: "error" }] } });
    const authed = (query: string) => fetch(`${base}${routes.getEgressLog.path}${query}`, { headers: { authorization: `Bearer ${TOKEN}` } });
    for (const query of ["?limit=0", "?limit=501", "?outcome=maybe", "?from=yesterday", "?cursor=-1", "?summary=yes", "?extra=1"]) expect((await authed(query)).status, query).toBe(400);
    const without = await start(false);
    expect(await createClient({ baseUrl: without.base, token: TOKEN }).call("getEgressLog", { query: {} })).toMatchObject({ ok: false, error: { status: 503 } });
    expect(await createClient({ baseUrl: without.base, token: TOKEN }).call("getNetworkMode", {})).toMatchObject({ ok: false, error: { status: 503 } });
  });
});

describe("GET/PUT /mermaide/v1/network", () => {
  it("turns local-only mode on without a restart: the next non-loopback request is blocked", async () => {
    const { base, egress, changes } = await start();
    const client = createClient({ baseUrl: base, token: TOKEN });
    expect(await client.call("getNetworkMode", {})).toEqual({ ok: true, value: { localOnly: false, allowHosts: [] } });
    const on = await client.call("putNetworkMode", { body: { localOnly: true, allowHosts: ["GPU.lan", "10.0.0.5", "[::2]"] } });
    expect(on).toEqual({ ok: true, value: { mode: { localOnly: true, allowHosts: ["gpu.lan", "10.0.0.5", "::2"] }, cut: 0 } });
    await expect(egress.fetch("https://api.openai.com/v1/models", { purpose: "model:openai" })).rejects.toBeInstanceOf(EgressBlockedError);
    expect(egress.allows("gpu.lan")).toBe(true);
    expect(await client.call("getEgressLog", { query: { outcome: "blocked" } })).toMatchObject({ ok: true, value: { records: [{ host: "api.openai.com", purpose: "model:openai" }] } });
    expect(await client.call("putNetworkMode", { body: { localOnly: false, allowHosts: [] } })).toMatchObject({ ok: true, value: { mode: { localOnly: false } } });
    expect(egress.allows("api.openai.com")).toBe(true);
    expect(changes).toEqual([
      { localOnly: true, cut: 0 },
      { localOnly: false, cut: 0 },
    ]);
    const put = (body: unknown) => fetch(`${base}${routes.putNetworkMode.path}`, { method: "PUT", headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" }, body: JSON.stringify(body) });
    for (const body of [{ localOnly: "yes", allowHosts: [] }, { localOnly: true }, { localOnly: true, allowHosts: ["http://x.com"] }, { localOnly: true, allowHosts: ["a b"] }, { localOnly: true, allowHosts: ["x.com/path"] }, { localOnly: true, allowHosts: [], extra: 1 }]) {
      expect((await put(body)).status, JSON.stringify(body)).toBe(400);
    }
    expect(egress.localOnly).toBe(false);
  });

  it("refuses every Privacy route without the token, from a foreign Origin, or with a foreign Host", async () => {
    const { base, egress } = await start();
    const host = new URL(base).host;
    const body = JSON.stringify({ localOnly: true, allowHosts: [] });
    const cases: [string, string, string | undefined][] = [
      [`${base}${routes.getEgressLog.path}`, "GET", undefined],
      [`${base}${routes.getNetworkMode.path}`, "GET", undefined],
      [`${base}${routes.putNetworkMode.path}`, "PUT", body],
    ];
    for (const [url, method, payload] of cases) {
      expect(await raw(url, method, { host }, payload), `${method} ${url} without token`).toBe(401);
      expect(await raw(url, method, { host, authorization: `Bearer ${TOKEN}`, origin: "https://evil.example" }, payload), `${method} ${url} foreign origin`).toBe(403);
      expect(await raw(url, method, { host: "evil.example", authorization: `Bearer ${TOKEN}` }, payload), `${method} ${url} foreign host`).toBe(403);
      expect(await raw(url, method, { host, authorization: "Bearer wrong-token-0123456789-abcdefghijklmnop" }, payload), `${method} ${url} wrong token`).toBe(401);
    }
    expect(egress.localOnly).toBe(false);
  });
});
