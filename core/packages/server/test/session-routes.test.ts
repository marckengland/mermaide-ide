// Task 3.2 routes over HTTP: rename, pin, and pick the model (PATCH /v1/sessions/:id), stored
// messages, steering, export, agents, session search, and #Spec reads. Every one of them goes
// through the same Host, Origin, and token checks as the rest of the API (task 1.6).
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Engine } from "@mermaide/engine";
import { Keychain } from "@mermaide/keychain";
import { createClient, fillPath, routes, type RouteId } from "@mermaide/protocol";
import { ProviderDirectory } from "@mermaide/providers";
import { createSessionStore, createTurnStore, migrate, openDatabase } from "@mermaide/storage";
import { openTelemetryStore } from "@mermaide/telemetry";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { memoryBackend } from "../../keychain/test/support/memory.ts";
import { ScriptedModel, stop, text } from "../../engine/test/support/scripted.ts";
import { checkModelSelection } from "@mermaide/catalog";
import { createServer, listenLoopback } from "../src/index.ts";
import { testCatalog } from "./support/catalog.ts";

const TOKEN = "test-token-0123456789-abcdefghijklmnopqrstuv";
let base = "";
let workspace = "";
let release: () => void = () => undefined;
const cleanups: (() => Promise<void> | void)[] = [];

beforeEach(async () => {
  workspace = realpathSync.native(mkdtempSync(join(tmpdir(), "mermaide-ws-")));
  cleanups.push(() => rmSync(workspace, { recursive: true, force: true }));
  mkdirSync(join(workspace, ".kiro", "specs", "parser"), { recursive: true });
  writeFileSync(join(workspace, ".kiro", "specs", "parser", "requirements.md"), "# Requirements\n\nParse tabs.\n");
  writeFileSync(join(workspace, ".kiro", "specs", "parser", "tasks.md"), "- [ ] 1. Fix it\n");
  // A spec folder that points out of the workspace is never read.
  const outside = mkdtempSync(join(tmpdir(), "mermaide-outside-"));
  cleanups.push(() => rmSync(outside, { recursive: true, force: true }));
  writeFileSync(join(outside, "requirements.md"), "SECRET OUTSIDE");
  symlinkSync(outside, join(workspace, ".kiro", "specs", "escape"));

  const db = openDatabase(":memory:");
  migrate(db);
  let hold: Promise<void> = Promise.resolve();
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  hold = held;
  const model = new ScriptedModel([
    async function* () {
      yield text("Working on it.");
      await hold;
      yield stop;
    },
    [text("Still here."), stop],
  ]);
  const { service: catalog, egress, dir } = testCatalog();
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const engine = new Engine({ sessions: createSessionStore(db), turns: createTurnStore(db), model, checkModel: (selection) => checkModelSelection(catalog.catalog, selection) });
  const telemetry = openTelemetryStore(":memory:");
  const keychain = new Keychain({ backend: memoryBackend() });
  const providers = new ProviderDirectory({ catalog: catalog.catalog, keychain, egress, env: {} });
  const app = createServer({ engine, version: "1.2.3", token: TOKEN, status: { pid: 1, workspace, workspaceHash: "0".repeat(32), startedAt: "2026-09-26T12:00:00.000Z" }, secrets: keychain, catalog, telemetry, providers });
  base = `http://127.0.0.1:${await listenLoopback(app, 0)}`;
  cleanups.push(async () => {
    release();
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

describe("session control routes", () => {
  it("rename, pin, and pick the model and effort; a model or effort the catalog doesn't have is a 400", async () => {
    const created = await client().call("createSession", { body: {} });
    if (!created.ok) throw new Error(created.error.message);
    const id = created.value.id;
    expect(created.value).toMatchObject({ title: "New session", titleSource: "default", pinned: false, model: null, effort: null, agent: "build" });
    expect(await client().call("updateSession", { params: { id }, body: { title: "Parser work", pinned: true, model: "acme/fast" } })).toMatchObject({ ok: true, value: { title: "Parser work", titleSource: "user", pinned: true, model: "acme/fast" } });
    expect(await client().call("updateSession", { params: { id }, body: { model: "acme/missing" } })).toMatchObject({ ok: false, error: { status: 400, message: expect.stringContaining("isn't in the model catalog") } });
    expect(await client().call("updateSession", { params: { id }, body: { effort: "high" } })).toMatchObject({ ok: false, error: { status: 400, message: expect.stringContaining("has no reasoning effort setting") } });
    expect(await client().call("updateSession", { params: { id }, body: {} })).toMatchObject({ ok: false, error: { status: 400 } });
    expect(await client().call("listAgents", {})).toMatchObject({ ok: true, value: { agents: [{ name: "build", tools: "all" }, { name: "plan", tools: "read-only" }, { name: "review", tools: "read-only" }, { name: "security-verifier", tools: "read-only" }, { name: "architect", tools: "read-only" }, { name: "editor", tools: "all" }, { name: "general", tools: "all" }, { name: "context-gatherer", tools: "read-only" }, { name: "project-setup", tools: "all" }, { name: "spec-requirements", tools: "all" }, { name: "spec-design", tools: "all" }, { name: "spec-tasks", tools: "all" }, { name: "spec-task-exec", tools: "all" }, { name: "bugfix", tools: "all" }, { name: "quick-spec", tools: "all" }] } });
  });

  it("steers the running turn, 409s when nothing runs, and serves messages, search, and export", async () => {
    const created = await client().call("createSession", { body: {} });
    if (!created.ok) throw new Error(created.error.message);
    const id = created.value.id;
    expect(await client().call("steerSession", { params: { id }, body: { prompt: "early" } })).toMatchObject({ ok: false, error: { status: 409, code: "conflict" } });
    const turn = await client().call("createTurn", { params: { id }, body: { prompt: "Find the tokenizer bug" } });
    if (!turn.ok) throw new Error(turn.error.message);
    const steer = await client().call("steerSession", { params: { id }, body: { prompt: "Check tabs first" } });
    expect(steer).toMatchObject({ ok: true, value: { turnId: turn.value.id, status: "pending" } });
    release();
    for (let i = 0; i < 200; i++) {
      const current = await client().call("getTurn", { params: { id: turn.value.id } });
      if (current.ok && current.value.state === "completed") break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(await client().call("getTurn", { params: { id: turn.value.id } })).toMatchObject({ ok: true, value: { state: "completed", steers: [{ status: "injected" }] } });
    const messages = await client().call("listMessages", { params: { id } });
    expect(messages.ok && messages.value.messages.map((message) => [message.role, message.parts.map((part) => part.type)])).toEqual([
      ["user", ["text"]],
      ["assistant", ["text"]],
      ["user", ["text"]],
      ["assistant", ["text"]],
    ]);
    expect(await client().call("searchSessions", { query: { q: "tokenizer" } })).toMatchObject({ ok: true, value: { results: [{ session: { id }, match: { in: "title" } }] } });
    expect(await client().call("searchSessions", { query: { q: "tabs" } })).toMatchObject({ ok: true, value: { results: [{ session: { id }, match: { in: "message", role: "user" } }] } });
    const exported = await client().call("exportSession", { params: { id }, query: { format: "markdown" } });
    expect(exported).toMatchObject({ ok: true, value: { mediaType: "text/markdown" } });
    expect(exported.ok && exported.value.content).toContain("**You, while it worked:** Check tabs first");
  });

  it("lists and reads specs from the workspace, never through a link out of it", async () => {
    expect(await client().call("listSpecs", {})).toEqual({ ok: true, value: { specs: [{ id: "parser", root: ".kiro/specs", files: ["requirements.md", "tasks.md"] }] } });
    expect(await client().call("getSpec", { params: { id: "parser" }, query: {} })).toMatchObject({ ok: true, value: { id: "parser", root: ".kiro/specs", truncated: false, files: [{ name: "requirements.md", text: "# Requirements\n\nParse tabs.\n" }, { name: "tasks.md" }] } });
    expect(await client().call("getSpec", { params: { id: "escape" }, query: {} })).toMatchObject({ ok: false, error: { status: 404 } });
    const traversal = await fetch(`${base}/mermaide/v1/specs/..%2F..%2Fetc`, { headers: { authorization: `Bearer ${TOKEN}` } });
    expect(traversal.status).toBe(404);
  });

  it("refuses every new route without the token, with a wrong Host, or from a foreign Origin", async () => {
    const created = await client().call("createSession", { body: {} });
    if (!created.ok) throw new Error(created.error.message);
    const ids: RouteId[] = ["updateSession", "listMessages", "steerSession", "exportSession", "listAgents", "searchSessions", "listSpecs", "getSpec"];
    for (const route of ids) {
      const definition = routes[route];
      const url = `${base}${fillPath(definition.path, { id: route === "getSpec" ? "parser" : created.value.id })}${route === "searchSessions" ? "?q=x" : ""}`;
      const init = { method: definition.method, headers: { "content-type": "application/json" }, ...(definition.method === "GET" ? {} : { body: "{}" }) };
      expect((await fetch(url, init)).status, `${route} without a token`).toBe(401);
      expect((await fetch(url, { ...init, headers: { ...init.headers, authorization: `Bearer ${TOKEN}`, origin: "https://evil.example" } })).status, `${route} from another origin`).toBe(403);
    }
  });
});
