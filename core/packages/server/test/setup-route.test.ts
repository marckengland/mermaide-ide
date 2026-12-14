// Task 4.4: `POST /mermaide/v1/setup` (`/init`, R4.6) starts a Supervised project-setup session
// with its first turn and the four targets, through the Host, Origin, and token checks. Without a
// setup port (no config compiler) it answers 503.
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { Engine, PROJECT_SETUP_AGENT } from "@mermaide/engine";
import { Keychain } from "@mermaide/keychain";
import { createClient, routes, type ProjectSetupTarget } from "@mermaide/protocol";
import { ProviderDirectory } from "@mermaide/providers";
import { createSessionStore, createTurnStore, migrate, openDatabase } from "@mermaide/storage";
import { openTelemetryStore } from "@mermaide/telemetry";
import { afterEach, describe, expect, it } from "vitest";
import { memoryBackend } from "../../keychain/test/support/memory.ts";
import { ScriptedModel, stop, text } from "../../engine/test/support/scripted.ts";
import { createServer, listenLoopback, type SetupPort } from "../src/index.ts";
import { testCatalog } from "./support/catalog.ts";

const TOKEN = "test-token-0123456789-abcdefghijklmnopqrstuv";
const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const TARGETS: readonly ProjectSetupTarget[] = [
  { document: "product", path: ".mermaide/steering/product.md", exists: false, connector: null },
  { document: "tech", path: ".mermaide/steering/tech.md", exists: false, connector: null },
  { document: "structure", path: ".mermaide/steering/structure.md", exists: false, connector: null },
  { document: "agents", path: "AGENTS.md", exists: true, connector: null },
];

async function start(setup: ((workspace: string) => SetupPort) | undefined): Promise<{ readonly base: string; readonly engine: Engine }> {
  const workspace = realpathSync(mkdtempSync(path.join(tmpdir(), "mermaide-setup-route-")));
  cleanups.push(() => rmSync(workspace, { recursive: true, force: true }));
  const db = openDatabase(":memory:");
  migrate(db);
  const { service: catalog, egress, dir } = testCatalog();
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const engine = new Engine({ sessions: createSessionStore(db), turns: createTurnStore(db), model: new ScriptedModel([[text("Nothing to draft."), stop]]) });
  const telemetry = openTelemetryStore(":memory:");
  const keychain = new Keychain({ backend: memoryBackend() });
  const providers = new ProviderDirectory({ catalog: catalog.catalog, keychain, egress, env: {} });
  const app = createServer({ engine, version: "1.2.3", token: TOKEN, status: { pid: 1, workspace, workspaceHash: "0".repeat(32), startedAt: "2026-09-28T12:00:00.000Z" }, secrets: keychain, catalog, telemetry, providers, ...(setup ? { setup: setup(workspace) } : {}) });
  const base = `http://127.0.0.1:${await listenLoopback(app, 0)}`;
  cleanups.push(async () => {
    await app.close();
    await engine.close();
    await egress.close();
    telemetry.close();
    db.close();
  });
  return { base, engine };
}

const post = (url: string, headers: Readonly<Record<string, string>>) =>
  new Promise<number>((resolve, reject) => {
    const request = httpRequest(url, { method: "POST", headers: { "content-type": "application/json", ...headers } }, (response) => {
      response.resume();
      resolve(response.statusCode ?? 0);
    });
    request.on("error", reject);
    request.end("{}");
  });

describe("POST /mermaide/v1/setup", () => {
  it("starts a Supervised project-setup session with its first turn and the targets", async () => {
    const { base, engine } = await start((workspace) => ({ root: workspace, targets: () => Promise.resolve(TARGETS) }));
    const started = await createClient({ baseUrl: base, token: TOKEN }).call("startProjectSetup", { body: {} });
    if (!started.ok) throw new Error(started.error.message);
    expect(started.value.session).toMatchObject({ agent: PROJECT_SETUP_AGENT, mode: "supervised", type: "vibe" });
    expect(started.value.turn.sessionId).toBe(started.value.session.id);
    expect(started.value.targets).toEqual(TARGETS);
    await engine.turns.whenIdle();
    const bad = await fetch(`${base}${routes.startProjectSetup.path}`, { method: "POST", headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" }, body: JSON.stringify({ model: 7 }) });
    expect(bad.status).toBe(400);
  });

  it("answers 503 without a setup port, and when the targets can't be read", async () => {
    const without = await start(undefined);
    expect(await createClient({ baseUrl: without.base, token: TOKEN }).call("startProjectSetup", { body: {} })).toMatchObject({ ok: false, error: { status: 503 } });
    const broken = await start((workspace) => ({ root: workspace, targets: () => Promise.reject(new Error("EACCES")) }));
    expect(await createClient({ baseUrl: broken.base, token: TOKEN }).call("startProjectSetup", { body: {} })).toMatchObject({ ok: false, error: { status: 503, message: expect.stringContaining("EACCES") } });
  });

  it("refuses the route without the token, from a foreign Origin, or with a foreign Host", async () => {
    const { base, engine } = await start((workspace) => ({ root: workspace, targets: () => Promise.resolve(TARGETS) }));
    const url = `${base}${routes.startProjectSetup.path}`;
    const host = new URL(base).host;
    expect(await post(url, { host })).toBe(401);
    expect(await post(url, { host, authorization: `Bearer ${TOKEN}`, origin: "https://evil.example" })).toBe(403);
    expect(await post(url, { host: "evil.example", authorization: `Bearer ${TOKEN}` })).toBe(403);
    expect(engine.listSessions()).toHaveLength(0);
  });
});
