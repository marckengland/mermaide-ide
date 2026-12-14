// Task 4.7 (stage 2): the MCP routes and the OAuth callback, against the real McpManager with a
// real stdio server and a local Streamable HTTP server behind a small OAuth authorization server.
// The JSON routes need the token like every other; the callback is tokenless (the browser can't
// send it) but checks Host, Origin, and Sec-Fetch-Mode, and takes a pending sign-in's `state`
// once: a wrong state, a replay, and a refused sign-in are 400s, and its page holds no secrets.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { McpServer } from "@mermaide/config";
import { Egress } from "@mermaide/egress";
import { Engine } from "@mermaide/engine";
import { Keychain } from "@mermaide/keychain";
import { Redactor, SecretReferences, environmentLookup } from "@mermaide/policy";
import { BROWSER_PATHS, McpMeter, McpServerList, McpServerView, McpSignIn, McpStarterInstallResult, McpStarterList, Session, SessionId, TurnId } from "@mermaide/protocol";
import { ProviderDirectory } from "@mermaide/providers";
import { Sandbox } from "@mermaide/sandbox";
import { createSessionStore, createTurnStore, migrate, openDatabase } from "@mermaide/storage";
import { openTelemetryStore } from "@mermaide/telemetry";
import { afterEach, describe, expect, it } from "vitest";
import { memoryBackend } from "../../keychain/test/support/memory.ts";
import { ScriptedModel, stop, text } from "../../engine/test/support/scripted.ts";
import { McpManager, mcpPort, STARTER_PACK, type McpPortOptions, type StarterEntry } from "../../mcp/src/index.ts";
import { startHttpFixture } from "../../mcp/test/support.ts";
import { createServer, listenLoopback } from "../src/index.ts";
import { testCatalog } from "./support/catalog.ts";

const TOKEN = "test-token-0123456789-abcdefghijklmnopqrstuv";
const FIXTURE = fileURLToPath(new URL("../../mcp/test/fixtures/stdio-server.mjs", import.meta.url));
const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const entry = (name: string, config: unknown): McpServer => ({ name, scope: "workspace", source: { connector: "mermaide", path: "/ws/.mermaide/settings/mcp.json", line: 2 }, config, overridden: [] });

async function start(servers: readonly McpServer[], portOptions: (input: { readonly dir: string; readonly manager: McpManager; readonly turns: ReturnType<typeof createTurnStore> }) => McpPortOptions = () => ({})) {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), "mermaide-mcp-routes-")));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const workspace = path.join(dir, "ws");
  mkdirSync(workspace);
  const db = openDatabase(":memory:");
  migrate(db);
  const { service: catalog, egress: catalogEgress, dir: catalogDir } = testCatalog();
  cleanups.push(() => rmSync(catalogDir, { recursive: true, force: true }));
  const turns = createTurnStore(db);
  const engine = new Engine({ sessions: createSessionStore(db), turns, model: new ScriptedModel([[text("ok"), stop]]) });
  const telemetry = openTelemetryStore(":memory:");
  const keychain = new Keychain({ backend: memoryBackend() });
  const egress = new Egress({ auditLog: path.join(dir, "egress.jsonl") });
  let port = 0;
  const manager = new McpManager({
    workspace,
    egress,
    keychain,
    secrets: new SecretReferences({ lookups: [environmentLookup({})], known: new Redactor() }),
    sandbox: new Sandbox({ available: false, reason: "disabled", detail: "tests" }),
    profile: () => {
      throw new Error("no sandboxed servers here");
    },
    baseEnv: { PATH: process.env.PATH ?? "" },
    redirectUrl: () => `http://127.0.0.1:${port}${BROWSER_PATHS.mcpOAuthCallback}`,
    connectTimeoutMs: 15_000,
  });
  const providers = new ProviderDirectory({ catalog: catalog.catalog, keychain, egress: catalogEgress, env: {} });
  const app = createServer({ engine, version: "1.2.3", token: TOKEN, status: { pid: 1, workspace, workspaceHash: "0".repeat(32), startedAt: "2026-09-28T12:00:00.000Z" }, secrets: keychain, catalog, telemetry, providers, mcp: mcpPort(manager, portOptions({ dir, manager, turns })) });
  port = await listenLoopback(app, 0);
  cleanups.push(async () => {
    await app.close();
    await manager.close();
    await engine.close();
    await egress.close();
    await catalogEgress.close();
    telemetry.close();
    db.close();
  });
  await manager.apply(servers);
  return { base: `http://127.0.0.1:${port}`, port, manager, dir, db, turns };
}

interface Reply {
  readonly status: number;
  readonly body: string;
  readonly headers: Readonly<Record<string, string | string[] | undefined>>;
}
function send(url: string, options: { readonly method?: string; readonly headers?: Readonly<Record<string, string>>; readonly body?: unknown } = {}): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const headers = options.body === undefined ? (options.headers ?? {}) : { ...options.headers, "content-type": "application/json" };
    const request = httpRequest(url, { method: options.method ?? "GET", headers }, (response) => {
      let body = "";
      response.on("data", (chunk: Buffer) => (body += chunk.toString("utf8")));
      response.on("end", () => resolve({ status: response.statusCode ?? 0, body, headers: response.headers }));
    });
    request.on("error", reject);
    request.end(options.body === undefined ? undefined : JSON.stringify(options.body));
  });
}
const auth = { authorization: `Bearer ${TOKEN}` };
const api = (base: string, route: string, method = "GET") => send(`${base}/mermaide/v1/mcp${route}`, { method, headers: auth });
const json = (reply: Reply): unknown => JSON.parse(reply.body);

describe("MCP routes", () => {
  it("list servers with status and tools, and enable, disable, and reconnect them; 404, 400, 502, and the token checks", async () => {
    const core = await start([entry("local", { command: process.execPath, args: [FIXTURE] }), entry("off", { command: process.execPath, args: [FIXTURE], disabled: true }), entry("gone", { url: "http://127.0.0.1:1/mcp" })]);
    const listed = McpServerList.parse(json(await api(core.base, "/servers")));
    expect(listed.servers.map((server) => [server.name, server.state.kind, server.transport, server.tools.length])).toEqual([
      ["gone", "failed", "http", 0],
      ["local", "connected", "stdio", 4],
      ["off", "disabled", "stdio", 0],
    ]);
    expect(listed.servers.find((server) => server.name === "local")).toMatchObject({ scope: "workspace", source: { path: "/ws/.mermaide/settings/mcp.json", line: 2 }, sandboxed: false, enabled: true });

    expect(McpServerView.parse(json(await api(core.base, "/servers/local/disable", "POST")))).toMatchObject({ enabled: false, state: { kind: "disabled" }, tools: [] });
    expect(McpServerView.parse(json(await api(core.base, "/servers/off/enable", "POST")))).toMatchObject({ enabled: true, enabledOverride: true, state: { kind: "connected" } });
    expect((await api(core.base, "/servers/local/reconnect", "POST")).status).toBe(400);
    expect(McpServerView.parse(json(await api(core.base, "/servers/off/reconnect", "POST"))).state.kind).toBe("connected");

    expect(await api(core.base, "/servers/nope/enable", "POST")).toMatchObject({ status: 404 });
    expect(await api(core.base, "/servers/bad%20name/enable", "POST")).toMatchObject({ status: 404 });
    expect(await api(core.base, "/servers/off/sign-in", "POST")).toMatchObject({ status: 400 });
    // A remote server that can't be reached: the sign-in can't start, and that's the server's failure.
    const unreachable = await api(core.base, "/servers/gone/sign-in", "POST");
    expect(unreachable.status).toBe(502);
    expect(json(unreachable)).toMatchObject({ error: { code: "bad_gateway" } });

    expect((await send(`${core.base}/mermaide/v1/mcp/servers`)).status).toBe(401);
    expect((await send(`${core.base}/mermaide/v1/mcp/servers`, { headers: { ...auth, host: `localhost:${core.port}` } })).status).toBe(403);
    expect((await send(`${core.base}/mermaide/v1/mcp/servers`, { headers: { ...auth, origin: "https://evil.example" } })).status).toBe(403);
  });

  it("OAuth callback: tokenless but Host-, Origin-, and mode-checked; a wrong state, a replay, and a refused sign-in are refused", async () => {
    const fixture = await startHttpFixture({ oauth: true });
    cleanups.push(() => fixture.close());
    const core = await start([entry("remote", { url: fixture.mcpUrl })]);
    const callback = `${core.base}${BROWSER_PATHS.mcpOAuthCallback}`;
    const signIn = async () => McpSignIn.parse(json(await api(core.base, "/servers/remote/sign-in", "POST")));

    // A refused sign-in (the user said no): the state is used up and the server shows as failed.
    const first = await signIn();
    expect(first.server.state.kind).toBe("needs_auth");
    const firstState = new URL(first.authorizationUrl ?? "").searchParams.get("state") ?? "";
    expect(firstState).not.toBe("");
    expect((await send(`${callback}?state=${firstState}&error=access_denied`)).status).toBe(400);
    expect(core.manager.get("remote")?.state).toMatchObject({ kind: "failed", error: expect.stringContaining("access_denied") });

    // Sign in again: a new state. The browser follows the authorization server's redirect.
    const second = await signIn();
    const secondUrl = new URL(second.authorizationUrl ?? "");
    expect(secondUrl.searchParams.get("redirect_uri")).toBe(callback);
    expect(secondUrl.searchParams.get("state")).not.toBe(firstState);
    const redirected = await send(secondUrl.href);
    const back = new URL(String(redirected.headers.location));
    expect(`${back.origin}${back.pathname}`).toBe(callback);
    const code = back.searchParams.get("code") ?? "";
    const state = back.searchParams.get("state") ?? "";

    // The checks before the state is looked at, then a wrong state: none of these use it up.
    expect((await send(back.href, { headers: { host: `localhost:${core.port}` } })).status).toBe(403);
    expect((await send(back.href, { headers: { origin: "https://evil.example" } })).status).toBe(403);
    expect((await send(back.href, { headers: { "sec-fetch-mode": "no-cors" } })).status).toBe(403);
    expect((await send(back.href, { method: "POST" })).status).toBe(401);
    expect((await send(`${callback}?code=${code}&state=not-the-state`)).status).toBe(400);
    expect((await send(`${callback}?code=${code}`)).status).toBe(400);
    expect(core.manager.get("remote")?.state.kind).toBe("needs_auth");

    const done = await send(back.href, { headers: { "sec-fetch-mode": "navigate" } });
    expect(done.status).toBe(200);
    expect(done.body).toContain("Signed in");
    expect(done.body).toContain("remote");
    for (const secret of [code, state, ...fixture.issued]) expect(done.body).not.toContain(secret);
    expect(done.headers).toMatchObject({ "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "referrer-policy": "no-referrer" });
    expect(String(done.headers["content-security-policy"])).toContain("default-src 'none'");
    // No CORS: a page can't read the result.
    expect(Object.keys(done.headers).filter((name) => name.startsWith("access-control-"))).toEqual([]);
    expect(core.manager.get("remote")?.state.kind).toBe("connected");
    expect(fixture.issued).toHaveLength(1);

    // The same redirect again: the state was used up.
    const replay = await send(back.href);
    expect(replay.status).toBe(400);
    expect(replay.body).toContain("already used");
    expect(fixture.issued).toHaveLength(1);
    expect((await signIn()).authorizationUrl).toBeNull();
  });
  it("schema token meter: per-server schema tokens, stored calls, and suggestions over a configured threshold, behind the token", async () => {
    const core = await start([entry("used", { command: process.execPath, args: [FIXTURE] }), entry("idle", { command: process.execPath, args: [FIXTURE] }), entry("off", { command: process.execPath, args: [FIXTURE], disabled: true })], ({ turns }) => ({ usage: (input) => turns.toolUsage(input) }));
    const at = new Date().toISOString();
    const sessionId = SessionId.parse("ses_00000000000000000000000001");
    const turnId = TurnId.parse("trn_00000000000000000000000001");
    createSessionStore(core.db).insert(Session.parse({ id: sessionId, title: "t", titleSource: "user", type: "vibe", mode: "autopilot", status: "idle", pinned: false, model: null, effort: null, agent: "build", createdAt: at, updatedAt: at }));
    core.turns.insertTurn({ id: turnId, sessionId, ordinal: 1, state: "completed", prompt: "go", operationKey: null, requestFingerprint: "f", step: 1, error: null, agent: "build", model: null, effort: null, attachments: [], createdAt: at, updatedAt: at, endedAt: at });
    core.turns.insertToolCalls([{ id: "call-1", turnId, step: 1, position: 0, providerCallId: "p1", name: "mcp:used.echo", args: {}, effect: "side-effect", idempotencyKey: "k1", status: "completed", output: "ok", isError: false, editedFiles: [], createdAt: at, startedAt: null, endedAt: null }]);
    const listed = McpServerList.parse(json(await api(core.base, "/servers")));
    const tokens = listed.servers.find((server) => server.name === "used")?.schemaTokens ?? 0;
    expect(tokens).toBeGreaterThan(0);
    expect(listed.servers.find((server) => server.name === "off")?.schemaTokens).toBe(0);
    const under = McpMeter.parse(json(await api(core.base, "/meter")));
    expect(under).toMatchObject({ approx: true, totalTokens: tokens * 2, thresholdTokens: 8000, overThreshold: false, suggestions: [] });
    const over = McpMeter.parse(json(await api(core.base, `/meter?thresholdTokens=${tokens}&unusedDays=3`)));
    expect(over).toMatchObject({ overThreshold: true, unusedDays: 3 });
    expect(over.servers.find((server) => server.name === "used")).toMatchObject({ recentCalls: 1, lastUsedAt: at, unused: false });
    expect(over.suggestions).toEqual([{ name: "idle", tokens, lastUsedAt: null }]);
    expect((await api(core.base, "/meter?thresholdTokens=0")).status).toBe(400);
    expect((await send(`${core.base}/mermaide/v1/mcp/meter`)).status).toBe(401);
    expect((await send(`${core.base}/mermaide/v1/mcp/meter`, { headers: { ...auth, origin: "https://evil.example" } })).status).toBe(403);
  });
  it("starter pack: list with installed scopes, add an entry to a scope's settings/mcp.json, and it connects; 404, 409, 400, and the token", async () => {
    // A pack entry that runs the stdio fixture, so the installed server really connects.
    const fixtureEntry: StarterEntry = { id: "fixture", name: "Fixture", description: "The test server.", category: "starter", license: "MIT", source: "https://example.com/fixture", keys: [], mcpServer: { command: process.execPath, args: [FIXTURE] } };
    const core = await start([], ({ dir, manager }) => {
      const files = { workspace: path.join(dir, "ws", ".mermaide", "settings", "mcp.json"), user: path.join(dir, "home", ".mermaide", "settings", "mcp.json") };
      return {
        starter: {
          files,
          pack: [...STARTER_PACK, fixtureEntry],
          // What the config compiler does with the written file (the real Core recompiles).
          afterInstall: async () => {
            const servers = (["workspace", "user"] as const).flatMap((scope) => {
              if (!existsSync(files[scope])) return [];
              const parsed = JSON.parse(readFileSync(files[scope], "utf8")) as { mcpServers: Record<string, unknown> };
              return Object.entries(parsed.mcpServers).map(([name, config]): McpServer => ({ name, scope, source: { connector: "mermaide", path: files[scope] }, config, overridden: [] }));
            });
            await manager.apply(servers);
          },
        },
      };
    });
    const starters = McpStarterList.parse(json(await api(core.base, "/starter")));
    expect(starters.entries.map((starter) => [starter.id, starter.category, starter.transport, starter.keys, starter.installed])).toEqual([
      ["github", "starter", "http", ["GITHUB_PERSONAL_ACCESS_TOKEN"], []],
      ["playwright", "starter", "stdio", [], []],
      ["dbhub", "starter", "stdio", ["DATABASE_URL"], []],
      ["context7", "add-on", "stdio", [], []],
      ["fixture", "starter", "stdio", [], []],
    ]);
    const install = (body: unknown) => send(`${core.base}/mermaide/v1/mcp/starter/install`, { method: "POST", headers: auth, body });
    const done = McpStarterInstallResult.parse(json(await install({ id: "fixture", scope: "workspace" })));
    expect(done).toEqual({ id: "fixture", scope: "workspace", path: path.join(core.dir, "ws", ".mermaide", "settings", "mcp.json") });
    expect(JSON.parse(readFileSync(done.path, "utf8"))).toEqual({ mcpServers: { fixture: { command: process.execPath, args: [FIXTURE] } } });
    expect(core.manager.get("fixture")?.state.kind).toBe("connected");
    expect(McpStarterList.parse(json(await api(core.base, "/starter"))).entries.find((starter) => starter.id === "fixture")?.installed).toEqual(["workspace"]);
    expect((await install({ id: "fixture", scope: "workspace" })).status).toBe(409);
    expect((await install({ id: "nope", scope: "workspace" })).status).toBe(404);
    expect((await install({ id: "fixture", scope: "team" })).status).toBe(400);
    expect((await install({ id: "fixture", scope: "workspace", extra: true })).status).toBe(400);
    mkdirSync(path.join(core.dir, "home", ".mermaide", "settings"), { recursive: true });
    writeFileSync(path.join(core.dir, "home", ".mermaide", "settings", "mcp.json"), "{ broken");
    expect((await install({ id: "github", scope: "user" })).status).toBe(400);
    expect((await send(`${core.base}/mermaide/v1/mcp/starter/install`, { method: "POST", body: { id: "github", scope: "workspace" } })).status).toBe(401);
    expect((await send(`${core.base}/mermaide/v1/mcp/starter`)).status).toBe(401);
  });
});
