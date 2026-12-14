// Task 3.3 routes over HTTP: list and answer attention cards (R2.12), and decide a Supervised
// review (R2.3). Every one goes through the Host, Origin, and token checks (task 1.6).
import { rmSync } from "node:fs";
import { Engine, questionTool } from "@mermaide/engine";
import { Keychain } from "@mermaide/keychain";
import { createClient, fillPath, routes, type RouteId } from "@mermaide/protocol";
import { ProviderDirectory } from "@mermaide/providers";
import { createSessionStore, createTurnStore, migrate, openDatabase } from "@mermaide/storage";
import { openTelemetryStore } from "@mermaide/telemetry";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { memoryBackend } from "../../keychain/test/support/memory.ts";
import { call, ScriptedModel, stop, text, tool, toolCalls } from "../../engine/test/support/scripted.ts";
import { createServer, listenLoopback } from "../src/index.ts";
import { testCatalog } from "./support/catalog.ts";

const TOKEN = "test-token-0123456789-abcdefghijklmnopqrstuv";
let base = "";
const cleanups: (() => Promise<void> | void)[] = [];

beforeEach(async () => {
  const db = openDatabase(":memory:");
  migrate(db);
  const model = new ScriptedModel([
    [call("q", "question", { question: "Tabs or spaces?", options: [{ label: "Tabs" }, { label: "Spaces" }], allowText: false }), toolCalls],
    [text("Spaces it is."), stop],
    [call("e", "edit"), toolCalls],
    [text("Edited."), stop],
  ]);
  const edit = tool({ name: "edit", effect: "side-effect", run: async () => ({ output: "edited", editedFiles: ["src/a.ts"] }) });
  const { service: catalog, egress, dir } = testCatalog();
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const engine = new Engine({ sessions: createSessionStore(db), turns: createTurnStore(db), model, tools: [questionTool, edit] });
  const telemetry = openTelemetryStore(":memory:");
  const keychain = new Keychain({ backend: memoryBackend() });
  const providers = new ProviderDirectory({ catalog: catalog.catalog, keychain, egress, env: {} });
  const app = createServer({ engine, version: "1.2.3", token: TOKEN, status: { pid: 1, workspace: dir, workspaceHash: "0".repeat(32), startedAt: "2026-09-27T12:00:00.000Z" }, secrets: keychain, catalog, telemetry, providers });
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
const until = async (check: () => Promise<boolean>, what: string): Promise<void> => {
  for (let i = 0; i < 300; i++) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`timed out waiting for ${what}`);
};

describe("attention routes", () => {
  it("list pending cards and answer one once: the same answer again is a 200, a different one a 409", async () => {
    const created = await client().call("createSession", { body: { title: "Style" } });
    if (!created.ok) throw new Error(created.error.message);
    const turn = await client().call("createTurn", { params: { id: created.value.id }, body: { prompt: "Format the file" } });
    if (!turn.ok) throw new Error(turn.error.message);
    await until(async () => {
      const listed = await client().call("listAttention", { query: {} });
      return listed.ok && listed.value.attention.length === 1;
    }, "the question card");
    const listed = await client().call("listAttention", { query: { session: created.value.id } });
    if (!listed.ok) throw new Error(listed.error.message);
    const [card] = listed.value.attention;
    expect(card).toMatchObject({ kind: "question", status: "pending", summary: "Tabs or spaces?", options: [{ id: "o1", label: "Tabs" }, { id: "o2", label: "Spaces" }] });
    if (!card) return;
    expect(await client().call("getSession", { params: { id: created.value.id } })).toMatchObject({ ok: true, value: { status: "awaiting_user" } });

    expect(await client().call("answerAttention", { params: { id: card.id }, body: { text: "tabs" } })).toMatchObject({ ok: false, error: { status: 400 } });
    expect(await client().call("answerAttention", { params: { id: card.id }, body: {} })).toMatchObject({ ok: false, error: { status: 400 } });
    expect(await client().call("answerAttention", { params: { id: card.id }, body: { optionId: "o2" } })).toMatchObject({ ok: true, value: { id: card.id, status: "answered", answer: { optionId: "o2", text: null } } });
    expect(await client().call("answerAttention", { params: { id: card.id }, body: { optionId: "o2" } })).toMatchObject({ ok: true, value: { status: "answered" } });
    expect(await client().call("answerAttention", { params: { id: card.id }, body: { optionId: "o1" } })).toMatchObject({ ok: false, error: { status: 409, code: "conflict" } });
    expect(await client().call("answerAttention", { params: { id: `att_${"0".repeat(32)}` }, body: { optionId: "o1" } })).toMatchObject({ ok: false, error: { status: 404 } });
    expect((await fetch(`${base}/mermaide/v1/attention/not-an-id/answer`, { method: "POST", headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" }, body: JSON.stringify({ optionId: "o1" }) })).status).toBe(404);
    await until(async () => {
      const current = await client().call("getTurn", { params: { id: turn.value.id } });
      return current.ok && current.value.state === "completed";
    }, "the turn to finish");
    expect(await client().call("listAttention", { query: {} })).toEqual({ ok: true, value: { attention: [] } });
    expect(await client().call("listAttention", { query: { status: "all" } })).toMatchObject({ ok: true, value: { attention: [{ id: card.id, status: "answered" }] } });
    expect(await client().call("getSession", { params: { id: created.value.id } })).toMatchObject({ ok: true, value: { status: "completed" } });
  });

  it("switch a session to Supervised, and approve its review over the review route", async () => {
    const created = await client().call("createSession", { body: {} });
    if (!created.ok) throw new Error(created.error.message);
    const id = created.value.id;
    expect(await client().call("updateSession", { params: { id }, body: { mode: "supervised" } })).toMatchObject({ ok: true, value: { mode: "supervised" } });
    // Use up the question script first, answering it, so the edit script plays next.
    const asked = await client().call("createTurn", { params: { id }, body: { prompt: "Ask first" } });
    if (!asked.ok) throw new Error(asked.error.message);
    let questionId = "";
    await until(async () => {
      const listed = await client().call("listAttention", { query: {} });
      questionId = listed.ok ? (listed.value.attention[0]?.id ?? "") : "";
      return questionId !== "";
    }, "the question card");
    await client().call("answerAttention", { params: { id: questionId }, body: { optionId: "o1" } });
    const turn = await client().call("createTurn", { params: { id }, body: { prompt: "Edit it" } });
    if (!turn.ok) throw new Error(turn.error.message);
    await until(async () => {
      const current = await client().call("getTurn", { params: { id: turn.value.id } });
      return current.ok && current.value.state === "awaiting_review";
    }, "the review");
    const cards = await client().call("listAttention", { query: {} });
    expect(cards).toMatchObject({ ok: true, value: { attention: [{ kind: "review", turnId: turn.value.id, detail: { files: ["src/a.ts"] }, options: [{ id: "approve" }] }] } });
    expect((await fetch(`${base}/v1/turns/${turn.value.id}/review`, { method: "POST", headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" }, body: "{}" })).status).toBe(400);
    expect(await client().call("completeReview", { params: { id: turn.value.id }, body: { decision: "reject" } })).toMatchObject({ ok: false, error: { status: 503 } });
    expect(await client().call("completeReview", { params: { id: turn.value.id }, body: { decision: "approve" } })).toMatchObject({ ok: true, value: { state: "completed" } });
    expect(await client().call("listAttention", { query: {} })).toEqual({ ok: true, value: { attention: [] } });
  });

  it("refuses the attention routes without the token or from a foreign Origin", async () => {
    const ids: RouteId[] = ["listAttention", "answerAttention"];
    for (const route of ids) {
      const definition = routes[route];
      const url = `${base}${fillPath(definition.path, { id: `att_${"0".repeat(32)}` })}`;
      const init = { method: definition.method, headers: { "content-type": "application/json" }, ...(definition.method === "GET" ? {} : { body: JSON.stringify({ optionId: "allow" }) }) };
      expect((await fetch(url, init)).status, `${route} without a token`).toBe(401);
      expect((await fetch(url, { ...init, headers: { ...init.headers, authorization: `Bearer ${TOKEN}`, origin: "https://evil.example" } })).status, `${route} from another origin`).toBe(403);
    }
  });
});
