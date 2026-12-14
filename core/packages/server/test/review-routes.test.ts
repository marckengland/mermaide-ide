// Task 3.5 routes over HTTP: change review (R1.7) and rewind (R11.2), against a real engine with
// real shadow-git checkpoints. Every route goes through the Host, Origin, and token checks.
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Engine } from "@mermaide/engine";
import { Workspace, writeTool } from "@mermaide/tools";
import { Keychain } from "@mermaide/keychain";
import { createClient, fillPath, routes, type RouteId, type SessionId, type TurnId } from "@mermaide/protocol";
import { ProviderDirectory } from "@mermaide/providers";
import { Snapshot } from "@mermaide/snapshot";
import { createSessionStore, createTurnStore, migrate, openDatabase } from "@mermaide/storage";
import { openTelemetryStore } from "@mermaide/telemetry";
import { afterEach, describe, expect, it } from "vitest";
import { memoryBackend } from "../../keychain/test/support/memory.ts";
import { call, ScriptedModel, stop, text, toolCalls } from "../../engine/test/support/scripted.ts";
import { createServer, listenLoopback } from "../src/index.ts";
import { testCatalog } from "./support/catalog.ts";

const TOKEN = "test-token-0123456789-abcdefghijklmnopqrstuv";
const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const ORIGINAL = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`).join("\n") + "\n";
const EDITED = ORIGINAL.replace("line 2\n", "line 2 edited\n").replace("line 25\n", "line 25 edited\n");

async function start(options: { readonly checkpoints: boolean }) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "mermaide-review-routes-")));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const ws = join(root, "ws");
  mkdirSync(ws);
  writeFileSync(join(ws, "a.txt"), ORIGINAL);
  const db = openDatabase(":memory:");
  migrate(db);
  const model = new ScriptedModel([[call("w1", "write", { path: "a.txt", content: EDITED }), toolCalls], [text("Edited."), stop], [call("w2", "write", { path: "b.txt", content: "b\n" }), toolCalls], [text("Added b."), stop]]);
  const { service: catalog, egress, dir } = testCatalog();
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const engine = new Engine({
    sessions: createSessionStore(db),
    turns: createTurnStore(db),
    model,
    tools: [writeTool({ workspace: new Workspace(ws) })],
    ...(options.checkpoints ? { checkpoints: { snapshot: new Snapshot({ worktree: ws, gitdir: join(root, "data", "snapshot") }) } } : {}),
  });
  const telemetry = openTelemetryStore(":memory:");
  const keychain = new Keychain({ backend: memoryBackend() });
  const providers = new ProviderDirectory({ catalog: catalog.catalog, keychain, egress, env: {} });
  const app = createServer({ engine, version: "1.2.3", token: TOKEN, status: { pid: 1, workspace: ws, workspaceHash: "0".repeat(32), startedAt: "2026-09-27T12:00:00.000Z" }, secrets: keychain, catalog, telemetry, providers });
  const base = `http://127.0.0.1:${await listenLoopback(app, 0)}`;
  cleanups.push(async () => {
    await app.close();
    await engine.close();
    await egress.close();
    telemetry.close();
    db.close();
  });
  return { base, ws, engine, client: createClient({ baseUrl: base, token: TOKEN }) };
}

type Client = Awaited<ReturnType<typeof start>>["client"];

async function editTurn(client: Client, engine: Engine, sessionId: SessionId, prompt: string): Promise<TurnId> {
  const turn = await client.call("createTurn", { params: { id: sessionId }, body: { prompt } });
  if (!turn.ok) throw new Error(turn.error.message);
  await engine.turns.whenIdle();
  return turn.value.id;
}

describe("review routes", () => {
  it("show a turn's diff and its snapshot side, reject one hunk, accept the other, and restore to a turn and back", async () => {
    const { client, engine, ws } = await start({ checkpoints: true });
    const created = await client.call("createSession", { body: {} });
    if (!created.ok) throw new Error(created.error.message);
    const id = created.value.id;
    const turn = await editTurn(client, engine, id, "Edit a.txt");

    const listed = await client.call("listChanges", { params: { id } });
    expect(listed).toMatchObject({ ok: true, value: { sessionId: id, turns: [{ turnId: turn, checkpoint: true, pending: 2, files: [{ path: "a.txt", additions: 2, deletions: 2 }] }] } });
    const diff = await client.call("getTurnDiff", { params: { id, turn } });
    if (!diff.ok) throw new Error(diff.error.message);
    const [first, second] = diff.value.files[0]?.hunks ?? [];
    if (!first || !second) throw new Error("expected two hunks");
    expect(first.lines).toContain("+line 2 edited");
    expect(await client.call("getSnapshotFile", { params: { id, turn }, query: { path: "a.txt" } })).toMatchObject({ ok: true, value: { path: "a.txt", exists: true, binary: false, content: ORIGINAL } });
    expect(await client.call("getSnapshotFile", { params: { id, turn }, query: { path: "../outside.txt" } })).toMatchObject({ ok: false, error: { status: 400 } });

    expect(await client.call("rejectHunk", { params: { id, turn, hunk: second.id } })).toMatchObject({ ok: true, value: { pending: 1 } });
    expect(readFileSync(join(ws, "a.txt"), "utf8")).toBe(ORIGINAL.replace("line 2\n", "line 2 edited\n"));
    expect(await client.call("acceptHunk", { params: { id, turn, hunk: second.id } })).toMatchObject({ ok: false, error: { status: 409 } });
    expect(await client.call("acceptHunk", { params: { id, turn, hunk: first.id } })).toMatchObject({ ok: true, value: { pending: 0 } });

    const second2 = await editTurn(client, engine, id, "Add b.txt");
    expect(await client.call("rejectAllChanges", { params: { id, turn: second2 } })).toMatchObject({ ok: true, value: { pending: 0 } });
    expect(() => readFileSync(join(ws, "b.txt"))).toThrow();
    expect(await client.call("acceptAllChanges", { params: { id, turn: second2 } })).toMatchObject({ ok: true, value: { pending: 0 } });

    const reverted = await client.call("revertSession", { params: { id }, body: { turnId: turn } });
    expect(reverted).toMatchObject({ ok: true, value: { id, revert: { turnId: turn, files: ["a.txt", "b.txt"] } } });
    expect(readFileSync(join(ws, "a.txt"), "utf8")).toBe(ORIGINAL);
    expect(await client.call("listTurns", { params: { id } })).toMatchObject({ ok: true, value: { turns: [{ id: turn, reverted: true }, { id: second2, reverted: true }] } });
    expect(await client.call("listChanges", { params: { id } })).toMatchObject({ ok: true, value: { turns: [] } });
    expect(await client.call("unrevertSession", { params: { id } })).toMatchObject({ ok: true, value: { revert: null } });
    expect(readFileSync(join(ws, "a.txt"), "utf8")).toBe(ORIGINAL.replace("line 2\n", "line 2 edited\n"));
    expect(await client.call("unrevertSession", { params: { id } })).toMatchObject({ ok: false, error: { status: 409 } });
  });

  it("answer 503 on a Core without checkpoints", async () => {
    const { client } = await start({ checkpoints: false });
    const created = await client.call("createSession", { body: {} });
    if (!created.ok) throw new Error(created.error.message);
    expect(await client.call("listChanges", { params: { id: created.value.id } })).toMatchObject({ ok: false, error: { status: 503 } });
  });

  it("refuse every review route without the token or from a foreign Origin, and read a malformed id as not found", async () => {
    const { base } = await start({ checkpoints: true });
    const ids: RouteId[] = ["revertSession", "unrevertSession", "listChanges", "getTurnDiff", "getSnapshotFile", "acceptHunk", "rejectHunk", "acceptAllChanges", "rejectAllChanges"];
    const params = { id: `ses_${"0".repeat(26)}`, turn: `trn_${"0".repeat(26)}`, hunk: `h_${"0".repeat(20)}` };
    for (const route of ids) {
      const definition = routes[route];
      const url = `${base}${fillPath(definition.path, params)}${route === "getSnapshotFile" ? "?path=a.txt" : ""}`;
      const init = { method: definition.method, headers: { "content-type": "application/json" }, ...(definition.method === "GET" ? {} : { body: JSON.stringify(route === "revertSession" ? { turnId: params.turn } : {}) }) };
      expect((await fetch(url, init)).status, `${route} without a token`).toBe(401);
      expect((await fetch(url, { ...init, headers: { ...init.headers, authorization: `Bearer ${TOKEN}`, origin: "https://evil.example" } })).status, `${route} from another origin`).toBe(403);
      expect((await fetch(url, { ...init, headers: { ...init.headers, authorization: `Bearer ${TOKEN}` } })).status, `${route} for an unknown session`).toBe(404);
    }
    const malformed = `${base}${fillPath(routes.rejectHunk.path, { ...params, hunk: "not-a-hunk" })}`;
    expect((await fetch(malformed, { method: "POST", headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" }, body: "{}" })).status).toBe(404);
  });
});
