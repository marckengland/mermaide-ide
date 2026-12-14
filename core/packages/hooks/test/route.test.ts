// `POST /mermaide/v1/hooks/events` (R5.1): the IDE's file events reach the real HookService
// through the real server, which answers before the hooks run; the route goes through the Host,
// Origin, and token checks, rejects a malformed body, and answers 503 without a hooks engine.
import { readFileSync, rmSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { join } from "node:path";
import { Engine } from "@mermaide/engine";
import { Keychain } from "@mermaide/keychain";
import { createClient, routes } from "@mermaide/protocol";
import { ProviderDirectory } from "@mermaide/providers";
import { createServer, listenLoopback } from "@mermaide/server";
import { createSessionStore, createTurnStore, migrate, openDatabase } from "@mermaide/storage";
import { openTelemetryStore } from "@mermaide/telemetry";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { memoryBackend } from "../../keychain/test/support/memory.ts";
import { testCatalog } from "../../server/test/support/catalog.ts";
import { ScriptedModel } from "../../engine/test/support/scripted.ts";
import { HookService } from "../src/index.ts";
import { command, hookItem, setup } from "./support.ts";

const TOKEN = "test-token-0123456789-abcdefghijklmnopqrstuv";
const env = await setup();
afterAll(() => rmSync(env.base, { recursive: true, force: true }));
const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function start(withHooks: boolean) {
  const db = openDatabase(":memory:");
  migrate(db);
  const { service: catalog, egress, dir } = testCatalog();
  const engine = new Engine({ sessions: createSessionStore(db), turns: createTurnStore(db), model: new ScriptedModel([]) });
  const hooks = new HookService({ engine: env.engine([hookItem("saved", [command("record", "PostFileSave", "cat > saved.json", { matcher: "\\.ts$" })])]), workspace: env.ws });
  const telemetry = openTelemetryStore(":memory:");
  const keychain = new Keychain({ backend: memoryBackend() });
  const providers = new ProviderDirectory({ catalog: catalog.catalog, keychain, egress, env: {} });
  const app = createServer({ engine, version: "1.2.3", token: TOKEN, status: { pid: 1, workspace: env.ws, workspaceHash: "0".repeat(32), startedAt: "2026-09-27T12:00:00.000Z" }, secrets: keychain, catalog, telemetry, providers, ...(withHooks ? { hooks } : {}) });
  const base = `http://127.0.0.1:${await listenLoopback(app, 0)}`;
  cleanups.push(async () => {
    await app.close();
    await engine.close();
    await egress.close();
    telemetry.close();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { base, hooks, client: createClient({ baseUrl: base, token: TOKEN }) };
}

const url = (base: string) => `${base}${routes.postHookEvents.path}`;
const body = JSON.stringify({ events: [{ trigger: "PostFileSave", path: "src/a.ts" }] });
const statusWithHost = (target: string, host: string) =>
  new Promise<number>((resolve, reject) => {
    const request = httpRequest(target, { method: "POST", headers: { host, authorization: `Bearer ${TOKEN}`, "content-type": "application/json" } }, (response) => {
      response.resume();
      resolve(response.statusCode ?? 0);
    });
    request.on("error", reject);
    request.end(body);
  });

describe.skipIf(process.platform === "win32")("POST /mermaide/v1/hooks/events", () => {
  it("takes the IDE's file events and fires the matching hooks after answering", async () => {
    const { client, hooks } = await start(true);
    const answer = await client.call("postHookEvents", { body: { events: [{ trigger: "PostFileSave", path: "src/a.ts" }, { trigger: "PostFileSave", path: "README.md" }, { trigger: "PostFileDelete", path: "src/b.ts" }] } });
    expect(answer).toEqual({ ok: true, value: { events: 3, hooks: 1 } });
    await hooks.idle();
    expect(JSON.parse(readFileSync(join(env.ws, "saved.json"), "utf8"))).toMatchObject({ hook_event_name: "PostFileSave", file_path: join(env.ws, "src/a.ts"), session_id: null });
  });

  it("rejects a malformed body", async () => {
    const { client } = await start(true);
    expect(await client.call("postHookEvents", { body: { events: [{ trigger: "OnSave", path: "a.ts" }] } as never })).toMatchObject({ ok: false, error: { status: 400 } });
    expect(await client.call("postHookEvents", { body: { events: [] } })).toMatchObject({ ok: false, error: { status: 400 } });
  });

  it("answers 503 without a hooks engine", async () => {
    const { client } = await start(false);
    expect(await client.call("postHookEvents", { body: { events: [{ trigger: "PostFileSave", path: "a.ts" }] } })).toMatchObject({ ok: false, error: { status: 503 } });
  });

  it("refuses requests without the token, from a foreign Origin, or with a foreign Host", async () => {
    const { base } = await start(true);
    const init = { method: "POST", headers: { "content-type": "application/json" }, body };
    expect((await fetch(url(base), init)).status).toBe(401);
    expect((await fetch(url(base), { ...init, headers: { ...init.headers, authorization: "Bearer wrong-token-0123456789-abcdefghijklmnop" } })).status).toBe(401);
    expect((await fetch(url(base), { ...init, headers: { ...init.headers, authorization: `Bearer ${TOKEN}`, origin: "https://evil.example" } })).status).toBe(403);
    expect(await statusWithHost(url(base), "evil.example")).toBe(403);
  });
});
