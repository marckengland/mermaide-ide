// Task 4.3: `GET /mermaide/v1/sessions/:id/prompt` shows the system prompt's sections with their
// estimated tokens (R17.6), through the Host, Origin, and token checks.
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ConfigItem } from "@mermaide/config";
import { Engine, estimateTokens, PromptBuilder } from "@mermaide/engine";
import { Keychain } from "@mermaide/keychain";
import { createClient, fillPath, routes } from "@mermaide/protocol";
import { ProviderDirectory } from "@mermaide/providers";
import { createSessionStore, createTurnStore, migrate, openDatabase } from "@mermaide/storage";
import { openTelemetryStore } from "@mermaide/telemetry";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { memoryBackend } from "../../keychain/test/support/memory.ts";
import { ScriptedModel, stop, text } from "../../engine/test/support/scripted.ts";
import { SteeringEngine, steeringLoadTool } from "../../steering/src/index.ts";
import { createServer, listenLoopback } from "../src/index.ts";
import { testCatalog } from "./support/catalog.ts";

const TOKEN = "test-token-0123456789-abcdefghijklmnopqrstuv";
let base = "";
let engine: Engine;
const cleanups: (() => Promise<void> | void)[] = [];

beforeEach(async () => {
  const workspace = realpathSync(mkdtempSync(path.join(tmpdir(), "mermaide-prompt-route-")));
  cleanups.push(() => rmSync(workspace, { recursive: true, force: true }));
  const steeringFile = path.join(workspace, ".mermaide", "steering", "tech.md");
  mkdirSync(path.dirname(steeringFile), { recursive: true });
  writeFileSync(steeringFile, "Use TypeScript.\n");
  const items: ConfigItem[] = [{ kind: "steering", id: "steering:tech", scope: "workspace", source: { connector: "mermaide", path: steeringFile }, data: {} }];
  const steering = new SteeringEngine({ workspace, items: () => items, readAccess: () => ({ allowed: true }) });
  const db = openDatabase(":memory:");
  migrate(db);
  const { service: catalog, egress, dir } = testCatalog();
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  engine = new Engine({ sessions: createSessionStore(db), turns: createTurnStore(db), model: new ScriptedModel([[text("Hi."), stop]]), tools: [steeringLoadTool(steering)], prompt: new PromptBuilder({ contributors: [steering], language: { displayLanguage: "en" } }) });
  const telemetry = openTelemetryStore(":memory:");
  const keychain = new Keychain({ backend: memoryBackend() });
  const providers = new ProviderDirectory({ catalog: catalog.catalog, keychain, egress, env: {} });
  const app = createServer({ engine, version: "1.2.3", token: TOKEN, status: { pid: 1, workspace, workspaceHash: "0".repeat(32), startedAt: "2026-09-27T12:00:00.000Z" }, secrets: keychain, catalog, telemetry, providers });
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
const statusWithHost = (url: string, host: string) =>
  new Promise<number>((resolve, reject) => {
    const request = httpRequest(url, { method: "GET", headers: { host, authorization: `Bearer ${TOKEN}` } }, (response) => {
      response.resume();
      resolve(response.statusCode ?? 0);
    });
    request.on("error", reject);
    request.end();
  });

describe("GET /mermaide/v1/sessions/:id/prompt", () => {
  it("previews the prompt before the first call, then shows the last call's sections with token counts", async () => {
    const session = await client().call("createSession", { body: {} });
    if (!session.ok) throw new Error(session.error.message);
    const preview = await client().call("getPromptContext", { params: { id: session.value.id } });
    expect(preview).toMatchObject({ ok: true, value: { sessionId: session.value.id, turnId: null, step: null, estimate: "approx", problems: [] } });

    const turn = await client().call("createTurn", { params: { id: session.value.id }, body: { prompt: "Hello" } });
    if (!turn.ok) throw new Error(turn.error.message);
    await engine.turns.whenIdle();
    const context = await client().call("getPromptContext", { params: { id: session.value.id } });
    if (!context.ok) throw new Error(context.error.message);
    expect(context.value).toMatchObject({ turnId: turn.value.id, step: 1, at: expect.any(String) });
    expect(context.value.sections.map((section) => [section.id, section.slot, section.source, section.stable])).toEqual([
      ["agent:build", "agent", null, true],
      ["rules", "rules", null, true],
      ["steering:tech", "steering-always", ".mermaide/steering/tech.md", true],
    ]);
    const tech = context.value.sections[2];
    expect(tech?.tokens).toBe(estimateTokens('<steering name="tech" inclusion="always" source=".mermaide/steering/tech.md">\nUse TypeScript.\n</steering>'));
    expect(context.value.totals).toEqual({ stable: context.value.totals.total, turn: 0, total: context.value.sections.reduce((sum, section) => sum + section.tokens, 0) });
    expect(await client().call("getPromptContext", { params: { id: `ses_${"9".repeat(26)}` } })).toMatchObject({ ok: false, error: { status: 404 } });
  });

  it("refuses the route without the token, from a foreign Origin, or with a foreign Host", async () => {
    const url = `${base}${fillPath(routes.getPromptContext.path, { id: `ses_${"0".repeat(26)}` })}`;
    expect((await fetch(url)).status).toBe(401);
    expect((await fetch(url, { headers: { authorization: `Bearer ${TOKEN}`, origin: "https://evil.example" } })).status).toBe(403);
    expect(await statusWithHost(url, "evil.example")).toBe(403);
  });
});
