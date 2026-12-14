// Task 4.2: the connector routes (`/mermaide/v1/connectors…`) over a real config service with the
// Kiro connector on a temp workspace, behind the Host, Origin, and token checks.
import { readFileSync, rmSync } from "node:fs";
import { request as httpRequest } from "node:http";
import path from "node:path";
import { ConfigService, connectorsPort, KiroConnector } from "@mermaide/config";
import { Engine } from "@mermaide/engine";
import { Keychain } from "@mermaide/keychain";
import { ConnectorList, ConnectorModeResult, createClient, routes, SyncConflictList, type RouteId } from "@mermaide/protocol";
import { ProviderDirectory } from "@mermaide/providers";
import { createSessionStore, createTodoStore, createTurnStore, migrate, openDatabase } from "@mermaide/storage";
import { openTelemetryStore } from "@mermaide/telemetry";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { tempDirs, writeTree, type Dirs } from "../../config/test/support.ts";
import { ScriptedModel } from "../../engine/test/support/scripted.ts";
import { memoryBackend } from "../../keychain/test/support/memory.ts";
import { createServer, listenLoopback, type ServerOptions } from "../src/index.ts";
import { testCatalog } from "./support/catalog.ts";

const TOKEN = "test-token-0123456789-abcdefghijklmnopqrstuv";
const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function start(connectors: ServerOptions["connectors"]): Promise<string> {
  const db = openDatabase(":memory:");
  migrate(db);
  const { service: catalog, egress, dir } = testCatalog();
  const engine = new Engine({ sessions: createSessionStore(db), turns: createTurnStore(db), model: new ScriptedModel([]), tools: [], todos: createTodoStore(db) });
  const telemetry = openTelemetryStore(":memory:");
  const keychain = new Keychain({ backend: memoryBackend() });
  const providers = new ProviderDirectory({ catalog: catalog.catalog, keychain, egress, env: {} });
  const app = createServer({ engine, version: "1.2.3", token: TOKEN, status: { pid: 1, workspace: dir, workspaceHash: "0".repeat(32), startedAt: "2026-09-27T12:00:00.000Z" }, secrets: keychain, catalog, telemetry, providers, ...(connectors ? { connectors } : {}) });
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
  cleanups.push(() => rmSync(dirs.root, { recursive: true, force: true }));
  writeTree(path.join(dirs.workspace, ".kiro"), {
    "steering/tech.md": "---\ninclusion: always\n---\n# Tech\n- Node 24\n",
    "hooks/manual.kiro.hook": { enabled: true, name: "Manual", version: "1", when: { type: "userTriggered" }, then: { type: "askAgent", prompt: "Check." } },
  });
  const service = new ConfigService({ workspace: dirs.workspace, userConfigDir: dirs.userDir, home: dirs.home, connectors: [new KiroConnector()], syncBaseDir: path.join(dirs.root, "base") });
  base = await start(connectorsPort(service));
});

const client = () => createClient({ baseUrl: base, token: TOKEN });
const value = <T>(result: { ok: true; value: T } | { ok: false; error: { message: string } }): T => {
  if (!result.ok) throw new Error(result.error.message);
  return result.value;
};
const send = (url: string, init: { method: string; headers: Record<string, string>; body?: string }) =>
  new Promise<number>((resolve, reject) => {
    const request = httpRequest(url, { method: init.method, headers: init.headers }, (response) => {
      response.resume();
      resolve(response.statusCode ?? 0);
    });
    request.on("error", reject);
    request.end(init.body);
  });

describe("connector routes", () => {
  it("lists connectors with their modes, what they loaded, and what they couldn't map", async () => {
    const list = ConnectorList.parse(value(await client().call("listConnectors", {})));
    expect(list.conflicts).toBe(0);
    expect(list.connectors).toEqual([
      {
        id: "kiro",
        modes: ["off", "read", "import", "sync"],
        mode: "read",
        conflicts: 0,
        scopes: [
          { id: "kiro", scope: "workspace", root: dirs.workspace, detected: true, mode: "read", active: "read", loaded: true, items: 1, overridden: 0, problems: 0, unmapped: [{ connector: "kiro", path: path.join(dirs.workspace, ".kiro", "hooks", "manual.kiro.hook"), reason: expect.stringContaining("userTriggered") }] },
          { id: "kiro", scope: "user", root: dirs.home, detected: false, mode: "off", active: "off", loaded: false, items: 0, overridden: 0, problems: 0, unmapped: [] },
        ],
      },
    ]);
  });

  it("sets a mode, runs Import once, and lists and resolves a two-way sync conflict with its three-way diff", async () => {
    const off = ConnectorModeResult.parse(value(await client().call("putConnectorMode", { params: { id: "kiro" }, body: { mode: "off" } })));
    expect(off).toMatchObject({ imported: null, connectors: { connectors: [{ mode: "off" }] } });

    const imported = ConnectorModeResult.parse(value(await client().call("importConnector", { params: { id: "kiro" } })));
    expect(imported.imported?.copied.map((file) => path.relative(dirs.workspace, file.to))).toEqual([path.join(".mermaide", "steering", "tech.md")]);
    expect(imported.imported?.skipped).toEqual([expect.objectContaining({ from: path.join(dirs.workspace, ".kiro", "hooks", "manual.kiro.hook") })]);

    ConnectorModeResult.parse(value(await client().call("putConnectorMode", { params: { id: "kiro" }, body: { mode: "sync" } })));
    writeTree(path.join(dirs.workspace, ".mermaide"), { "steering/tech.md": "---\ninclusion: always\n---\n# Tech\n- Node 24.21\n" });
    writeTree(path.join(dirs.workspace, ".kiro"), { "steering/tech.md": "---\ninclusion: always\n---\n# Tech\n- Node 22\n" });
    const { conflicts } = SyncConflictList.parse(value(await client().call("listConnectorConflicts", {})));
    expect(conflicts).toEqual([
      expect.objectContaining({
        id: "sync:kiro:steering/tech.md",
        diff: { baseKnown: true, conflicts: 1, chunks: [{ kind: "same", lines: ["---", "inclusion: always", "---", "# Tech"] }, { kind: "conflict", base: ["- Node 24"], ours: ["- Node 24.21"], theirs: ["- Node 22"] }] },
      }),
    ]);
    expect(ConnectorList.parse(value(await client().call("listConnectors", {}))).conflicts).toBe(1);
    const resolved = SyncConflictList.parse(value(await client().call("resolveConnectorConflict", { body: { id: "sync:kiro:steering/tech.md", take: "mermaide" } })));
    expect(resolved.conflicts).toEqual([]);
    expect(readFileSync(path.join(dirs.workspace, ".kiro", "steering", "tech.md"), "utf8")).toContain("- Node 24.21");
  });

  it("refuses unknown connectors, unsupported modes, bad bodies, and unknown conflicts", async () => {
    expect(await client().call("putConnectorMode", { params: { id: "claude" }, body: { mode: "read" } })).toMatchObject({ ok: false, error: { status: 404 } });
    expect(await client().call("putConnectorMode", { params: { id: "kiro" }, body: { mode: "mirror" } as never })).toMatchObject({ ok: false, error: { status: 400 } });
    expect(await client().call("putConnectorMode", { params: { id: "../etc" }, body: { mode: "read" } })).toMatchObject({ ok: false, error: { status: 404 } });
    expect(await client().call("resolveConnectorConflict", { body: { id: "sync:kiro:steering/none.md", take: "tool" } })).toMatchObject({ ok: false, error: { status: 404 } });
    expect(await client().call("resolveConnectorConflict", { body: { id: "x", take: "merged" } as never })).toMatchObject({ ok: false, error: { status: 400 } });
  });

  it("refuses every connector route without the token, from a foreign Origin, or with a foreign Host", async () => {
    const calls: { route: RouteId; path: string; body?: string }[] = [
      { route: "listConnectors", path: routes.listConnectors.path },
      { route: "putConnectorMode", path: "/mermaide/v1/connectors/kiro", body: JSON.stringify({ mode: "off" }) },
      { route: "importConnector", path: "/mermaide/v1/connectors/kiro/import" },
      { route: "listConnectorConflicts", path: routes.listConnectorConflicts.path },
      { route: "resolveConnectorConflict", path: routes.resolveConnectorConflict.path, body: JSON.stringify({ id: "sync:kiro:x", take: "tool" }) },
    ];
    for (const { route, path: urlPath, body } of calls) {
      const url = `${base}${urlPath}`;
      const method = routes[route].method;
      const json = body === undefined ? {} : { "content-type": "application/json" };
      expect(await send(url, { method, headers: { ...json, host: new URL(base).host }, ...(body === undefined ? {} : { body }) }), `${route} without a token`).toBe(401);
      expect(await send(url, { method, headers: { ...json, host: new URL(base).host, authorization: "Bearer wrong-token-0123456789-abcdefghijklmnopq" }, ...(body === undefined ? {} : { body }) }), `${route} with a wrong token`).toBe(401);
      expect(await send(url, { method, headers: { ...json, host: new URL(base).host, authorization: `Bearer ${TOKEN}`, origin: "https://evil.example" }, ...(body === undefined ? {} : { body }) }), `${route} from another origin`).toBe(403);
      expect(await send(url, { method, headers: { ...json, host: "evil.example", authorization: `Bearer ${TOKEN}` }, ...(body === undefined ? {} : { body }) }), `${route} with a foreign Host`).toBe(403);
    }
    // Nothing reached the service: the mode is still the default.
    expect(ConnectorList.parse(value(await client().call("listConnectors", {}))).connectors[0]?.mode).toBe("read");
  });

  it("answers 503 on a Core without connectors", async () => {
    const bare = await start(undefined);
    expect(await createClient({ baseUrl: bare, token: TOKEN }).call("listConnectors", {})).toMatchObject({ ok: false, error: { status: 503 } });
  });
});
