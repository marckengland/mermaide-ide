// Task 4.6: `GET`/`POST /mermaide/v1/hooks`, `POST /hooks/draft`, and `POST /hooks/run` through
// the real server, over the real HookManager, config compiler, and Kiro connector: listing and
// every change, a schema rejection (400, nothing written), a Kiro hook read in place (409),
// "Run now" with its last run in the list, a draft from a scripted cheap model, 503 without the
// Hooks view, and the Host, Origin, and token checks on every route.
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { join } from "node:path";
import { builtInConnectors, ConfigService } from "@mermaide/config";
import { defaultIds, Engine } from "@mermaide/engine";
import { Keychain } from "@mermaide/keychain";
import { createClient, routes, type RouteId } from "@mermaide/protocol";
import { ProviderDirectory } from "@mermaide/providers";
import { createServer, listenLoopback } from "@mermaide/server";
import { createSessionStore, createTurnStore, migrate, openDatabase } from "@mermaide/storage";
import { openTelemetryStore } from "@mermaide/telemetry";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { memoryBackend } from "../../keychain/test/support/memory.ts";
import { testCatalog } from "../../server/test/support/catalog.ts";
import { ScriptedModel, stop, text } from "../../engine/test/support/scripted.ts";
import { hookAdminPort, hookDraftChain, HookDrafter, HookManager, serializeHookFile } from "../src/index.ts";
import { setup } from "./support.ts";

const TOKEN = "test-token-0123456789-abcdefghijklmnopqrstuv";
const env = await setup();
afterAll(() => rmSync(env.base, { recursive: true, force: true }));
const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const DRAFT = { name: "Remind about tests", trigger: "Stop", action: { type: "agent", prompt: "Run the tests before you finish." } };
let n = 0;

async function start(withAdmin: boolean, draftChain: () => readonly string[] = () => ["fake/cheap"]) {
  const root = join(env.ws, `route-${++n}`);
  const workspace = join(root, "ws");
  const home = join(root, "home");
  mkdirSync(join(home, ".mermaide"), { recursive: true });
  mkdirSync(join(workspace, ".kiro", "hooks"), { recursive: true });
  writeFileSync(join(workspace, ".kiro", "hooks", "kiro.json"), serializeHookFile({ version: "v1", hooks: [{ name: "Kiro lint", trigger: "PostFileSave", action: { type: "command", command: "true" } }] }));
  const config = new ConfigService({ workspace, userConfigDir: join(home, ".mermaide"), home, connectors: builtInConnectors() });
  const hookEngine = env.engine(() => config.last?.effective ?? []);
  const draftModel = new ScriptedModel([[text("not json"), stop], [text(JSON.stringify(DRAFT)), stop]]);
  const manager = new HookManager({ config, engine: hookEngine, drafter: new HookDrafter({ chain: draftChain, client: () => draftModel, ids: defaultIds(Date.now) }) });
  const db = openDatabase(":memory:");
  migrate(db);
  const { service: catalog, egress, dir } = testCatalog();
  const engine = new Engine({ sessions: createSessionStore(db), turns: createTurnStore(db), model: new ScriptedModel([]) });
  const telemetry = openTelemetryStore(":memory:");
  const keychain = new Keychain({ backend: memoryBackend() });
  const providers = new ProviderDirectory({ catalog: catalog.catalog, keychain, egress, env: {} });
  const app = createServer({ engine, version: "1.2.3", token: TOKEN, status: { pid: 1, workspace, workspaceHash: "0".repeat(32), startedAt: "2026-09-27T12:00:00.000Z" }, secrets: keychain, catalog, telemetry, providers, ...(withAdmin ? { hookAdmin: hookAdminPort(manager) } : {}) });
  const base = `http://127.0.0.1:${await listenLoopback(app, 0)}`;
  cleanups.push(async () => {
    await app.close();
    await engine.close();
    await egress.close();
    telemetry.close();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { base, workspace, draftModel, client: createClient({ baseUrl: base, token: TOKEN }) };
}

const statusWithHost = (target: string, method: string, host: string, body?: string) =>
  new Promise<number>((resolve, reject) => {
    const request = httpRequest(target, { method, headers: { host, authorization: `Bearer ${TOKEN}`, ...(body ? { "content-type": "application/json" } : {}) } }, (response) => {
      response.resume();
      resolve(response.statusCode ?? 0);
    });
    request.on("error", reject);
    request.end(body);
  });

describe.skipIf(process.platform === "win32")("the Hooks view's routes", () => {
  it("list hooks and change them: create, update, disable, run, delete", async () => {
    const { client, workspace } = await start(true);
    const listed = await client.call("listHooks", {});
    if (!listed.ok) throw new Error(listed.error.message);
    expect(listed.value.hooks).toEqual([expect.objectContaining({ id: "hook:kiro/Kiro lint", origin: "kiro", readOnly: expect.stringContaining("reads this file in place") })]);
    expect(listed.value.starters.map((starter) => starter.id)).toEqual(["post-edit-checks", "stop-tests", "pre-write-secrets"]);

    const hook = { name: "Echo", trigger: "PostFileSave", matcher: "\\.md$", action: { type: "command", command: "echo ran; exit 0" } };
    const created = await client.call("changeHooks", { body: { op: "create", scope: "workspace", file: "echo", hook } });
    expect(created).toMatchObject({ ok: true, value: { id: "hook:echo/Echo", file: join(workspace, ".mermaide", "hooks", "echo.json") } });
    expect(await client.call("changeHooks", { body: { op: "update", id: "hook:echo/Echo", hook: { ...hook, matcher: "\\.mdx?$" } } })).toMatchObject({ ok: true, value: { list: { hooks: expect.arrayContaining([expect.objectContaining({ id: "hook:echo/Echo", matcher: "\\.mdx?$" })]) } } });

    const ran = await client.call("runHook", { body: { id: "hook:echo/Echo" } });
    expect(ran).toMatchObject({ ok: true, value: { id: "hook:echo/Echo", result: "passed", code: 0, stdout: "ran\n", trigger: "PostFileSave" } });
    const after = await client.call("listHooks", {});
    expect(after.ok && after.value.hooks.find((entry) => entry.id === "hook:echo/Echo")?.lastRun).toMatchObject({ result: "passed", code: 0 });

    expect(await client.call("changeHooks", { body: { op: "setEnabled", id: "hook:echo/Echo", enabled: false } })).toMatchObject({ ok: true, value: { list: { hooks: expect.arrayContaining([expect.objectContaining({ id: "hook:echo/Echo", enabled: false })]) } } });
    expect(await client.call("runHook", { body: { id: "hook:echo/Echo" } })).toMatchObject({ ok: false, error: { status: 409 } });
    expect(await client.call("changeHooks", { body: { op: "delete", id: "hook:echo/Echo" } })).toMatchObject({ ok: true, value: { id: null } });
  });

  it("rejects hooks that don't match the schema (400) and Kiro's hooks read in place (409), writing nothing", async () => {
    const { client, workspace } = await start(true);
    const bad = await client.call("changeHooks", { body: { op: "create", scope: "workspace", file: "bad", hook: { name: "Bad", trigger: "OnSave", action: { type: "command", command: "true" } } } });
    expect(bad).toMatchObject({ ok: false, error: { status: 400, message: expect.stringContaining("/trigger") } });
    expect(existsSync(join(workspace, ".mermaide", "hooks", "bad.json"))).toBe(false);
    expect(await client.call("changeHooks", { body: { op: "create", scope: "workspace", file: "../escape", hook: { name: "x" } } as never })).toMatchObject({ ok: false, error: { status: 400 } });
    expect(await client.call("changeHooks", { body: { op: "rename", id: "x" } as never })).toMatchObject({ ok: false, error: { status: 400 } });
    const kiroFile = join(workspace, ".kiro", "hooks", "kiro.json");
    const before = readFileSync(kiroFile, "utf8");
    expect(await client.call("changeHooks", { body: { op: "setEnabled", id: "hook:kiro/Kiro lint", enabled: false } })).toMatchObject({ ok: false, error: { status: 409, message: expect.stringContaining("Two-way sync") } });
    expect(await client.call("changeHooks", { body: { op: "delete", id: "hook:kiro/Kiro lint" } })).toMatchObject({ ok: false, error: { status: 409 } });
    expect(await client.call("changeHooks", { body: { op: "update", id: "hook:kiro/Kiro lint", hook: { name: "Kiro lint", trigger: "PostFileSave", action: { type: "command", command: "false" } } } })).toMatchObject({ ok: false, error: { status: 409 } });
    expect(readFileSync(kiroFile, "utf8")).toBe(before);
    expect(await client.call("changeHooks", { body: { op: "delete", id: "hook:missing/x" } })).toMatchObject({ ok: false, error: { status: 404 } });
    // An agent hook can't run by hand.
    await client.call("changeHooks", { body: { op: "create", scope: "workspace", file: "agent", hook: DRAFT } });
    expect(await client.call("runHook", { body: { id: "hook:agent/Remind about tests" } })).toMatchObject({ ok: false, error: { status: 400 } });
  });

  it("drafts a hook from a description, retrying an invalid draft, without writing it", async () => {
    const { client, workspace, draftModel } = await start(true);
    const drafted = await client.call("draftHook", { body: { description: "remind the agent to run tests before it stops", scope: "workspace" } });
    expect(drafted).toMatchObject({ ok: true, value: { status: "drafted", hook: DRAFT, attempts: 2, before: null, fileName: "remind-about-tests", file: join(workspace, ".mermaide", "hooks", "remind-about-tests.json") } });
    expect(draftModel.requests).toHaveLength(2);
    expect(existsSync(join(workspace, ".mermaide", "hooks", "remind-about-tests.json"))).toBe(false);
    const list = await client.call("listHooks", {});
    expect(list.ok && list.value.hooks.map((hook) => hook.id)).toEqual(["hook:kiro/Kiro lint"]);
    expect(await client.call("draftHook", { body: { description: "", scope: "workspace" } })).toMatchObject({ ok: false, error: { status: 400 } });
  });

  it("answers 503 with the reason when no model may draft (local-only without a local model), calling none", async () => {
    const chain = () => hookDraftChain({ sessionModel: null, cheap: ["fake/cheap"], defaults: ["fake/model"], localOnly: true, isLocal: (id) => id.startsWith("ollama/") });
    const { client, draftModel } = await start(true, chain);
    expect(await client.call("draftHook", { body: { description: "lint on save", scope: "workspace" } })).toMatchObject({ ok: false, error: { status: 503, message: expect.stringContaining("local-only mode") } });
    expect(draftModel.requests).toHaveLength(0);
  });

  it("answers 503 without the Hooks view", async () => {
    const { client } = await start(false);
    expect(await client.call("listHooks", {})).toMatchObject({ ok: false, error: { status: 503 } });
    expect(await client.call("changeHooks", { body: { op: "delete", id: "x" } })).toMatchObject({ ok: false, error: { status: 503 } });
    expect(await client.call("draftHook", { body: { description: "x", scope: "user" } })).toMatchObject({ ok: false, error: { status: 503 } });
    expect(await client.call("runHook", { body: { id: "x" } })).toMatchObject({ ok: false, error: { status: 503 } });
  });

  it("refuses every route without the token, from a foreign Origin, or with a foreign Host", async () => {
    const { base } = await start(true);
    const ids: RouteId[] = ["listHooks", "changeHooks", "draftHook", "runHook"];
    for (const id of ids) {
      const { method, path } = routes[id];
      const body = method === "GET" ? undefined : JSON.stringify(id === "changeHooks" ? { op: "delete", id: "x" } : id === "draftHook" ? { description: "x", scope: "workspace" } : { id: "x" });
      const init = { method, headers: body ? { "content-type": "application/json" } : {}, ...(body ? { body } : {}) };
      expect((await fetch(`${base}${path}`, init)).status, `${id} without a token`).toBe(401);
      expect((await fetch(`${base}${path}`, { ...init, headers: { ...init.headers, authorization: "Bearer wrong-token-0123456789-abcdefghijklmnop" } })).status, `${id} with a wrong token`).toBe(401);
      expect((await fetch(`${base}${path}`, { ...init, headers: { ...init.headers, authorization: `Bearer ${TOKEN}`, origin: "https://evil.example" } })).status, `${id} from a foreign Origin`).toBe(403);
      expect(await statusWithHost(`${base}${path}`, method, "evil.example", body), `${id} with a foreign Host`).toBe(403);
    }
  });
});
