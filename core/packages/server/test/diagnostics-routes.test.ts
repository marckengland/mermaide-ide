// Task 3.9: the IDE forwards Code-OSS diagnostics to the Core (`PUT /mermaide/v1/diagnostics`),
// and the agent reads them through its `lsp` tool; the session's todo list is readable at
// `GET /mermaide/v1/sessions/:id/todos`. Both go through the Host, Origin, and token checks.
import { rmSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { Engine } from "@mermaide/engine";
import { Keychain } from "@mermaide/keychain";
import { DiagnosticsHub } from "@mermaide/lsp";
import { createClient, fillPath, routes, type RouteId } from "@mermaide/protocol";
import { ProviderDirectory } from "@mermaide/providers";
import { createSessionStore, createTodoStore, createTurnStore, migrate, openDatabase, type TurnStore } from "@mermaide/storage";
import { openTelemetryStore } from "@mermaide/telemetry";
import { lspTool, Workspace } from "@mermaide/tools";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { memoryBackend } from "../../keychain/test/support/memory.ts";
import { call, ScriptedModel, stop, text, toolCalls } from "../../engine/test/support/scripted.ts";
import { createServer, listenLoopback } from "../src/index.ts";
import { testCatalog } from "./support/catalog.ts";

const TOKEN = "test-token-0123456789-abcdefghijklmnopqrstuv";
let base = "";
let hub: DiagnosticsHub;
let engine: Engine;
let turns: TurnStore;
const cleanups: (() => Promise<void> | void)[] = [];

beforeEach(async () => {
  const db = openDatabase(":memory:");
  migrate(db);
  const { service: catalog, egress, dir } = testCatalog();
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  hub = new DiagnosticsHub();
  const model = new ScriptedModel([
    [call("d", "lsp", { path: "src/a.ts" }), call("t", "todo", { todos: [{ content: "Fix the type error", status: "in_progress" }] }), toolCalls],
    [text("One error."), stop],
  ]);
  turns = createTurnStore(db);
  engine = new Engine({ sessions: createSessionStore(db), turns, model, tools: [lspTool({ workspace: new Workspace(dir), hub })], todos: createTodoStore(db) });
  const telemetry = openTelemetryStore(":memory:");
  const keychain = new Keychain({ backend: memoryBackend() });
  const providers = new ProviderDirectory({ catalog: catalog.catalog, keychain, egress, env: {} });
  const app = createServer({ engine, version: "1.2.3", token: TOKEN, status: { pid: 1, workspace: dir, workspaceHash: "0".repeat(32), startedAt: "2026-09-27T12:00:00.000Z" }, secrets: keychain, catalog, telemetry, providers, diagnostics: hub });
  base = `http://127.0.0.1:${await listenLoopback(app, 0)}`;
  cleanups.push(async () => {
    await app.close();
    await engine.close();
    await egress.close();
    telemetry.close();
    db.close();
  });
});
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const client = () => createClient({ baseUrl: base, token: TOKEN });
/** fetch can't set Host; node:http can (DNS rebinding sends a foreign one). */
const statusWithHost = (url: string, method: string, host: string) =>
  new Promise<number>((resolve, reject) => {
    const request = httpRequest(url, { method, headers: { host, authorization: `Bearer ${TOKEN}`, "content-type": "application/json" } }, (response) => {
      response.resume();
      resolve(response.statusCode ?? 0);
    });
    request.on("error", reject);
    request.end(method === "GET" ? undefined : JSON.stringify({ files: [] }));
  });
const error = (line: number, message: string) => ({ severity: "error" as const, message, source: "ts", code: "2322", range: { startLine: line, startCharacter: 4, endLine: line, endCharacter: 9 } });

describe("diagnostics forwarding", () => {
  it("takes the IDE's diagnostics, and the agent's lsp tool reads them; the todo list is readable too", async () => {
    const put = await client().call("putDiagnostics", { body: { files: [{ path: "src/a.ts", diagnostics: [error(2, "Type 'string' is not assignable to type 'number'.")] }, { path: "../outside.ts", diagnostics: [error(0, "ignored")] }] } });
    expect(put).toMatchObject({ ok: true, value: { files: 1, diagnostics: 1 } });
    expect(hub.fromIde).toBe(true);
    expect([...hub.ideAll().keys()]).toEqual(["src/a.ts"]);

    const session = await client().call("createSession", { body: {} });
    if (!session.ok) throw new Error(session.error.message);
    expect(await client().call("getTodos", { params: { id: session.value.id } })).toMatchObject({ ok: true, value: { items: [], updatedAt: null } });
    const turn = await client().call("createTurn", { params: { id: session.value.id }, body: { prompt: "Check a.ts" } });
    if (!turn.ok) throw new Error(turn.error.message);
    await engine.turns.whenIdle();
    const [lsp] = turns.toolCallsForTurn(turn.value.id);
    expect(lsp).toMatchObject({ name: "lsp", status: "completed", output: "src/a.ts (from the editor):\nsrc/a.ts:3:5 error [ts 2322] Type 'string' is not assignable to type 'number'." });
    expect(await client().call("getTodos", { params: { id: session.value.id } })).toMatchObject({ ok: true, value: { items: [{ id: "1", content: "Fix the type error", status: "in_progress" }] } });

    // `replace` (after the IDE reconnects) drops files it doesn't list; an empty list clears one.
    await client().call("putDiagnostics", { body: { files: [{ path: "src/b.ts", diagnostics: [error(0, "b")] }], replace: true } });
    expect([...hub.ideAll().keys()]).toEqual(["src/b.ts"]);
    await client().call("putDiagnostics", { body: { files: [{ path: "src/b.ts", diagnostics: [] }] } });
    expect(hub.ideAll().size).toBe(0);
  });

  it("rejects a malformed body", async () => {
    expect(await client().call("putDiagnostics", { body: { files: [{ path: "a.ts", diagnostics: [{ severity: "fatal" }] }] } as never })).toMatchObject({ ok: false, error: { status: 400 } });
  });

  it("refuses the routes without the token or from a foreign Origin", async () => {
    const ids: RouteId[] = ["putDiagnostics", "getTodos"];
    for (const route of ids) {
      const definition = routes[route];
      const url = `${base}${fillPath(definition.path, { id: `ses_${"0".repeat(26)}` })}`;
      const init = { method: definition.method, headers: { "content-type": "application/json" }, ...(definition.method === "GET" ? {} : { body: JSON.stringify({ files: [] }) }) };
      expect((await fetch(url, init)).status, `${route} without a token`).toBe(401);
      expect((await fetch(url, { ...init, headers: { ...init.headers, authorization: `Bearer ${TOKEN}`, origin: "https://evil.example" } })).status, `${route} from another origin`).toBe(403);
      expect(await statusWithHost(url, definition.method, "evil.example"), `${route} with a foreign Host`).toBe(403);
    }
  });
});
