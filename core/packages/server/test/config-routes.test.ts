// Task 4.1: `GET /mermaide/v1/config/effective` and `GET /mermaide/v1/config/unmapped` over a real
// config compiler with a fixture connector, behind the Host, Origin, and token checks.
import { rmSync } from "node:fs";
import { request as httpRequest } from "node:http";
import path from "node:path";
import { ConfigService, effectiveView, unmappedView } from "@mermaide/config";
import { Engine } from "@mermaide/engine";
import { Keychain } from "@mermaide/keychain";
import { createClient, EffectiveConfig, routes, UnmappedConfig, type RouteId } from "@mermaide/protocol";
import { ProviderDirectory } from "@mermaide/providers";
import { createSessionStore, createTodoStore, createTurnStore, migrate, openDatabase } from "@mermaide/storage";
import { openTelemetryStore } from "@mermaide/telemetry";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FixtureConnector, reported, tempDirs, writeTree, type Dirs } from "../../config/test/support.ts";
import { ScriptedModel } from "../../engine/test/support/scripted.ts";
import { memoryBackend } from "../../keychain/test/support/memory.ts";
import { createServer, listenLoopback, type ServerOptions } from "../src/index.ts";
import { testCatalog } from "./support/catalog.ts";

const TOKEN = "test-token-0123456789-abcdefghijklmnopqrstuv";
const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function start(config: ServerOptions["config"]): Promise<string> {
  const db = openDatabase(":memory:");
  migrate(db);
  const { service: catalog, egress, dir } = testCatalog();
  const engine = new Engine({ sessions: createSessionStore(db), turns: createTurnStore(db), model: new ScriptedModel([]), tools: [], todos: createTodoStore(db) });
  const telemetry = openTelemetryStore(":memory:");
  const keychain = new Keychain({ backend: memoryBackend() });
  const providers = new ProviderDirectory({ catalog: catalog.catalog, keychain, egress, env: {} });
  const app = createServer({ engine, version: "1.2.3", token: TOKEN, status: { pid: 1, workspace: dir, workspaceHash: "0".repeat(32), startedAt: "2026-09-27T12:00:00.000Z" }, secrets: keychain, catalog, telemetry, providers, ...(config ? { config } : {}) });
  const base = `http://127.0.0.1:${await listenLoopback(app, 0)}`;
  cleanups.push(async () => {
    await app.close();
    await engine.close();
    await egress.close();
    telemetry.close();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return base;
}

let dirs: Dirs;
let base = "";
beforeEach(async () => {
  dirs = tempDirs();
  const { root, workspace, home, userDir } = dirs;
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  writeTree(path.join(workspace, ".mermaide"), {
    "steering/tech.md": "---\ninclusion: always\n---\n",
    "hooks/bad.json": { version: "v1", hooks: [{ name: "x", trigger: "OnSave", action: { type: "command", command: "true" } }] },
    "settings/mcp.json": { mcpServers: { github: { command: "gh-mcp", env: { GITHUB_TOKEN: "ghp_literal", HOST: "$env:GH_HOST" } } } },
  });
  const kiro = new FixtureConnector(
    "kiro",
    new Map([
      [
        workspace,
        () => ({
          items: [reported({ kind: "steering", name: "tech", file: path.join(workspace, ".kiro", "steering", "tech.md"), data: {}, connector: "kiro" })],
          unmapped: [{ connector: "kiro", path: path.join(workspace, ".kiro", "hooks", "paste.kiro.hook"), reason: 'the trigger "onPaste" has no Mermaide equivalent' }],
        }),
      ],
    ]),
  );
  const service = new ConfigService({ workspace, userConfigDir: userDir, home, connectors: [kiro] });
  base = await start({ effective: async () => effectiveView(await service.compile()), unmapped: async () => unmappedView(await service.compile()) });
});

const client = () => createClient({ baseUrl: base, token: TOKEN });
/** fetch can't set Host; node:http can (DNS rebinding sends a foreign one). */
const statusWithHost = (url: string, host: string) =>
  new Promise<number>((resolve, reject) => {
    const request = httpRequest(url, { method: "GET", headers: { host, authorization: `Bearer ${TOKEN}` } }, (response) => {
      response.resume();
      resolve(response.statusCode ?? 0);
    });
    request.on("error", reject);
    request.end();
  });

describe("config routes", () => {
  it("GET /config/effective returns items with provenance, the winner of each key, masked MCP secrets, and schema problems with file and path", async () => {
    const result = await client().call("getEffectiveConfig", {});
    if (!result.ok) throw new Error(result.error.message);
    const config = EffectiveConfig.parse(result.value);
    const ws = path.join(dirs.workspace, ".mermaide");
    expect(config.items.filter((item) => item.id === "steering:tech")).toEqual([
      { kind: "steering", id: "steering:tech", scope: "workspace", source: { connector: "mermaide", path: path.join(ws, "steering", "tech.md") }, data: { inclusion: "always" } },
      { kind: "steering", id: "steering:tech", scope: "workspace", source: { connector: "kiro", path: path.join(dirs.workspace, ".kiro", "steering", "tech.md") }, data: {}, overriddenBy: `mermaide:${path.join(ws, "steering", "tech.md")}` },
    ]);
    expect(config.mcpServers).toEqual([expect.objectContaining({ name: "github", config: { command: "gh-mcp", env: { GITHUB_TOKEN: "[redacted]", HOST: "$env:GH_HOST" } } })]);
    expect(JSON.stringify(config)).not.toContain("ghp_literal");
    expect(config.problems).toEqual([expect.objectContaining({ file: path.join(ws, "hooks", "bad.json"), path: "/hooks/0/trigger", scope: "workspace", connector: "mermaide" })]);
    expect(config.connectors).toContainEqual({ id: "kiro", scope: "workspace", root: dirs.workspace, detected: true, mode: "read", active: "read", loaded: true });
    expect(config.files).toContainEqual({ path: path.join(ws, "hooks", "bad.json"), schema: "hooks", valid: false });
  });

  it("GET /config/unmapped lists what connectors couldn't map", async () => {
    const result = await client().call("getUnmappedConfig", {});
    if (!result.ok) throw new Error(result.error.message);
    expect(UnmappedConfig.parse(result.value)).toEqual({ unmapped: [{ connector: "kiro", path: path.join(dirs.workspace, ".kiro", "hooks", "paste.kiro.hook"), reason: 'the trigger "onPaste" has no Mermaide equivalent' }] });
  });

  it("refuses both routes without the token, from a foreign Origin, or with a foreign Host", async () => {
    const ids: RouteId[] = ["getEffectiveConfig", "getUnmappedConfig"];
    for (const route of ids) {
      const url = `${base}${routes[route].path}`;
      expect((await fetch(url)).status, `${route} without a token`).toBe(401);
      expect((await fetch(url, { headers: { authorization: "Bearer wrong-token-0123456789-abcdefghijklmnopq" } })).status, `${route} with a wrong token`).toBe(401);
      expect((await fetch(url, { headers: { authorization: `Bearer ${TOKEN}`, origin: "https://evil.example" } })).status, `${route} from another origin`).toBe(403);
      expect(await statusWithHost(url, "evil.example"), `${route} with a foreign Host`).toBe(403);
      expect((await fetch(url, { headers: { authorization: `Bearer ${TOKEN}` } })).status, `${route} with the token`).toBe(200);
    }
  });

  it("answers 503 on a Core without the config compiler", async () => {
    const bare = await start(undefined);
    expect(await createClient({ baseUrl: bare, token: TOKEN }).call("getEffectiveConfig", {})).toMatchObject({ ok: false, error: { status: 503 } });
  });
});
