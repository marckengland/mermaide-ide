import { Engine, type EngineDeps, type ModelClient, type ModelEvent } from "@mermaide/engine";
import { ApprovalId, buildOpenApiDocument, createClient, EventEnvelope, fillPath, routeGroup, routes, SessionId, StreamReset, TurnId } from "@mermaide/protocol";
import { createSessionStore, createTurnStore, migrate, openDatabase } from "@mermaide/storage";
import { readFileSync, statSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Keychain } from "@mermaide/keychain";
import { openTelemetryStore, priceCall, type TelemetryStore } from "@mermaide/telemetry";
import { ProviderDirectory } from "@mermaide/providers";
import { createServer, listenLoopback } from "../src/index.ts";
import { testCatalog } from "./support/catalog.ts";
import { LOCKED, memoryBackend, MISSING } from "../../keychain/test/support/memory.ts";

let base = "";
let close: () => Promise<void> = async () => {};

/** (Re)start the server with a fresh in-memory database and the given engine options. */
async function start(options: Omit<EngineDeps, "sessions" | "turns"> = {}, layer?: unknown): Promise<Engine> {
  await close();
  const db = openDatabase(":memory:");
  migrate(db);
  const engine = new Engine({ sessions: createSessionStore(db), turns: createTurnStore(db), ...options });
  secrets = memoryBackend();
  const { service: catalog, egress, dir } = testCatalog(layer);
  catalogDir = dir;
  telemetry = openTelemetryStore(":memory:");
  const keychain = new Keychain({ backend: secrets });
  const providers = new ProviderDirectory({ catalog: catalog.catalog, keychain, egress, env: {} });
  const app = createServer({ engine, version: "1.2.3", token: TOKEN, status: STATUS, secrets: keychain, catalog, telemetry, providers });
  base = `http://127.0.0.1:${await listenLoopback(app, 0)}`;
  close = async () => {
    await app.close();
    await engine.close();
    await egress.close();
    telemetry.close();
    db.close();
    close = async () => {};
  };
  return engine;
}

let engine: Engine;
let secrets: ReturnType<typeof memoryBackend>;
let telemetry: TelemetryStore;
let catalogDir = "";
beforeEach(async () => {
  engine = await start();
});
afterEach(async () => close());

const TOKEN = "test-token-0123456789-abcdefghijklmnopqrstuv";
const STATUS = { pid: 4242, workspace: "/work/demo", workspaceHash: "0".repeat(32), startedAt: "2026-09-26T12:00:00.000Z" };
const client = () => createClient({ baseUrl: base, token: TOKEN });

/** fetch with the bearer token, for requests the typed client can't make. */
const authed = (url: string, init: { method?: string; headers?: Record<string, string>; body?: string; signal?: AbortSignal } = {}) =>
  fetch(url, { ...init, headers: { authorization: `Bearer ${TOKEN}`, ...init.headers } });

describe("JSON routes through the typed client", () => {
  it("reports health with the version and protocol", async () => {
    expect(await client().call("health", {})).toEqual({ ok: true, value: { healthy: true, version: "1.2.3", protocol: 1 } });
  });

  it("creates, gets, and lists sessions", async () => {
    const created = await client().call("createSession", { body: { title: "Build the parser", mode: "supervised" } });
    expect(created).toMatchObject({ ok: true, value: { title: "Build the parser", mode: "supervised", type: "vibe" } });
    if (!created.ok) return;
    expect(await client().call("getSession", { params: { id: created.value.id } })).toEqual(created);
    const listed = await client().call("listSessions", {});
    expect(listed.ok && listed.value.sessions.map((s) => s.id)).toEqual([created.value.id]);
  });

  it("returns 404 with the error shape for an unknown or malformed session id", async () => {
    const missing = SessionId.parse("ses_00000000000000000000000000");
    expect(await client().call("getSession", { params: { id: missing } })).toEqual({ ok: false, error: { status: 404, code: "not_found", message: `No session ${missing}` } });
    const malformed = await authed(`${base}/v1/sessions/not-an-id`);
    expect(malformed.status).toBe(404);
    expect(await malformed.json()).toEqual({ error: { code: "not_found", message: "No such session" } });
  });

  it("returns 400 for an invalid body and for broken JSON", async () => {
    const invalid = await client().call("createSession", { body: { title: "" } });
    expect(invalid).toMatchObject({ ok: false, error: { status: 400, code: "bad_request" } });
    const broken = await authed(`${base}/v1/sessions`, { method: "POST", headers: { "content-type": "application/json" }, body: "{nope" });
    expect(broken.status).toBe(400);
    expect(await broken.json()).toMatchObject({ error: { code: "bad_request" } });
  });

  it("returns 404 with the error shape for an unknown route", async () => {
    const response = await authed(`${base}/v1/nothing`);
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: { code: "not_found", message: "No such route" } });
  });

  it("reports a network failure as an error value, not an exception", async () => {
    const offline = createClient({ baseUrl: "http://127.0.0.1:1", token: "x" });
    expect(await offline.call("health", {})).toMatchObject({ ok: false, error: { code: "network" } });
  });
});

describe("OpenAPI document", () => {
  it("is served at /v1/doc and matches the route table", async () => {
    const doc: unknown = await (await authed(`${base}/v1/doc`)).json();
    expect(doc).toEqual(buildOpenApiDocument("1.2.3"));
    expect(doc).toMatchObject({
      openapi: "3.1.0",
      components: { securitySchemes: { bearer: { type: "http", scheme: "bearer" } } },
      paths: {
        "/v1/sessions/{id}": { get: { parameters: [expect.objectContaining({ name: "id", in: "path", required: true })] } },
        "/v1/sessions": { post: { requestBody: { content: { "application/json": { schema: { properties: { mode: { enum: ["autopilot", "supervised"] } } } } } } } },
      },
    });
    expect(doc).toHaveProperty("paths");
    const paths = typeof doc === "object" && doc !== null && "paths" in doc && typeof doc.paths === "object" && doc.paths !== null ? Object.keys(doc.paths).sort() : [];
    expect(paths).toEqual([
      "/mermaide/v1/attention",
      "/mermaide/v1/attention/{id}/answer",
      "/mermaide/v1/billing/accounts",
      "/mermaide/v1/billing/balances/refresh",
      "/mermaide/v1/billing/imports",
      "/mermaide/v1/billing/otlp/export",
      "/mermaide/v1/billing/preview",
      "/mermaide/v1/billing/settings",
      "/mermaide/v1/external-agents",
      "/mermaide/v1/external-agents/settings",
      "/mermaide/v1/external-agents/custom",
      "/mermaide/v1/external-agents/{id}/install",
      "/mermaide/v1/crew",
      "/mermaide/v1/crew/settings",
      "/mermaide/v1/crew/refresh",
      "/mermaide/v1/crew/dispatch",
      "/mermaide/v1/crew/dashboard",
      "/mermaide/v1/crew/cards/{id}/link",
      "/mermaide/v1/board",
      "/mermaide/v1/board/queue",
      "/mermaide/v1/board/{id}/stop",
      "/v1/approvals/{id}",
      "/v1/doc",
      "/v1/event",
      "/v1/health",
      "/v1/prompts/templates",
      "/v1/sessions",
      "/v1/sessions/{id}",
      "/v1/sessions/{id}/turns",
      "/v1/sessions/{id}/messages",
      "/v1/sessions/{id}/steer",
      "/v1/sessions/{id}/auto",
      "/v1/sessions/{id}/export",
      "/v1/agents",
      "/v1/turns/{id}",
      "/v1/turns/{id}/abort",
      "/v1/turns/{id}/result",
      "/v1/turns/{id}/resume",
      "/v1/turns/{id}/review",
      "/mermaide/v1/status",
      "/mermaide/v1/sandbox",
      "/mermaide/v1/diagnostics",
      "/mermaide/v1/exclusion/check",
      "/mermaide/v1/hooks/events",
      "/mermaide/v1/git/apply",
      "/mermaide/v1/git/hooks/run",
      "/mermaide/v1/git/plans",
      "/mermaide/v1/hooks",
      "/mermaide/v1/hooks/draft",
      "/mermaide/v1/hooks/run",
      "/mermaide/v1/sessions/{id}/todos",
      "/mermaide/v1/sessions/{id}/prompt",
      "/mermaide/v1/secrets",
      "/mermaide/v1/secrets/{name}",
      "/mermaide/v1/catalog/models",
      "/mermaide/v1/catalog/refresh",
      "/mermaide/v1/code-reviews",
      "/mermaide/v1/code-reviews/settings",
      "/mermaide/v1/code-reviews/{id}",
      "/mermaide/v1/code-reviews/{id}/source",
      "/mermaide/v1/code-reviews/{id}/stop",
      "/mermaide/v1/budgets",
      "/mermaide/v1/companion",
      "/mermaide/v1/companion/confirm",
      "/mermaide/v1/companion/handoff",
      "/mermaide/v1/companion/pair",
      "/mermaide/v1/usage",
      "/mermaide/v1/usage/cache",
      "/mermaide/v1/usage/export",
      "/mermaide/v1/worktrees",
      "/mermaide/v1/worktrees/settings",
      "/mermaide/v1/worktrees/{id}/complete",
      "/mermaide/v1/worktrees/{id}/merge",
      "/mermaide/v1/worktrees/{id}/remove",
      "/mermaide/v1/worktrees/{id}/review",
      "/mermaide/v1/registry/open-vsx/{namespace}",
      "/mermaide/v1/audit",
      "/mermaide/v1/doctor",
      "/mermaide/v1/doctor/support",
      "/mermaide/v1/doctor/support/{id}",
      "/mermaide/v1/jobs",
      "/mermaide/v1/jobs/control",
      "/mermaide/v1/jobs/{id}/cancel",
      "/mermaide/v1/memory",
      "/mermaide/v1/memory/draft",
      "/mermaide/v1/memory/outcomes",
      "/mermaide/v1/memory/source/{id}",
      "/mermaide/v1/memory/proposals",
      "/mermaide/v1/memory/settings",
      "/mermaide/v1/memory/{id}",
      "/mermaide/v1/memory/{id}/remove",
      "/mermaide/v1/memory/{id}/review",
      "/mermaide/v1/monitors",
      "/mermaide/v1/monitors/{id}/control",
      "/mermaide/v1/monitors/{id}/remove",
      "/mermaide/v1/local-models/benchmark",
      "/mermaide/v1/local-models/recommendations",
      "/mermaide/v1/marketplace",
      "/mermaide/v1/marketplace/refresh",
      "/mermaide/v1/marketplace/plans",
      "/mermaide/v1/marketplace/apply",
      "/mermaide/v1/marketplace/report",
      "/mermaide/v1/marketplace/editor",
      "/mermaide/v1/marketplace/item",
      "/mermaide/v1/marketplace/contributions",
      "/mermaide/v1/providers",
      "/mermaide/v1/providers/{id}/check",
      "/mermaide/v1/presets",
      "/mermaide/v1/project",
      "/mermaide/v1/roles",
      "/mermaide/v1/routing",
      "/mermaide/v1/run/finish",
      "/mermaide/v1/sessions/search",
      "/mermaide/v1/sessions/{id}/sources",
      "/mermaide/v1/sessions/{id}/artifacts",
      "/mermaide/v1/sessions/{id}/artifacts/{artifact}",
      "/mermaide/v1/editor/commit-message",
      "/mermaide/v1/processes",
      "/mermaide/v1/processes/{id}/output",
      "/mermaide/v1/processes/{id}/stop",
      "/mermaide/v1/processes/{id}/keep",
      "/mermaide/v1/sessions/{id}/end",
      "/mermaide/v1/commands",
      "/mermaide/v1/sessions/{id}/command",
      "/mermaide/v1/sessions/{id}/goal",
      "/mermaide/v1/skills",
      "/mermaide/v1/skills/plans",
      "/mermaide/v1/skills/plans/{id}",
      "/mermaide/v1/skills/plans/{id}/apply",
      "/mermaide/v1/specs",
      "/mermaide/v1/specs/{id}",
      "/mermaide/v1/specs/{id}/approve/{phase}",
      "/mermaide/v1/specs/{id}/board-input",
      "/mermaide/v1/specs/{id}/bugfix",
      "/mermaide/v1/specs/{id}/bugfix/fix",
      "/mermaide/v1/specs/{id}/bugfix/reproduce",
      "/mermaide/v1/specs/{id}/bugfix/stop",
      "/mermaide/v1/specs/{id}/map",
      "/mermaide/v1/specs/{id}/phases/{phase}/start",
      "/mermaide/v1/specs/{id}/plan/execute",
      "/mermaide/v1/specs/{id}/property-tests",
      "/mermaide/v1/specs/{id}/receipts",
      "/mermaide/v1/specs/{id}/request-changes/{phase}",
      "/mermaide/v1/specs/{id}/run",
      "/mermaide/v1/specs/{id}/status",
      "/mermaide/v1/specs/{id}/tasks/run-all",
      "/mermaide/v1/specs/{id}/tasks/stop",
      "/mermaide/v1/specs/{id}/tasks/{task}/run",
      "/v1/sessions/{id}/revert",
      "/v1/sessions/{id}/unrevert",
      "/mermaide/v1/sessions/{id}/changes",
      "/mermaide/v1/sessions/{id}/turns/{turn}/diff",
      "/mermaide/v1/sessions/{id}/turns/{turn}/snapshot",
      "/mermaide/v1/setup",
      "/mermaide/v1/sessions/{id}/turns/{turn}/hunks/{hunk}/accept",
      "/mermaide/v1/sessions/{id}/turns/{turn}/hunks/{hunk}/reject",
      "/mermaide/v1/sessions/{id}/turns/{turn}/accept-all",
      "/mermaide/v1/sessions/{id}/turns/{turn}/reject-all",
      "/mermaide/v1/config/effective",
      "/mermaide/v1/config/unmapped",
      "/mermaide/v1/connectors",
      "/mermaide/v1/connectors/{id}",
      "/mermaide/v1/connectors/{id}/import",
      "/mermaide/v1/storage",
      "/mermaide/v1/storage/retention",
      "/mermaide/v1/storage/maintenance",
      "/mermaide/v1/decisions",
      "/mermaide/v1/decisions/metrics",
      "/mermaide/v1/decisions/settings",
      "/mermaide/v1/decisions/{id}/feedback",
      "/mermaide/v1/connectors/conflicts",
      "/mermaide/v1/connectors/conflicts/resolve",
      "/mermaide/v1/mcp/servers",
      "/mermaide/v1/mcp/servers/{name}/enable",
      "/mermaide/v1/mcp/servers/{name}/disable",
      "/mermaide/v1/mcp/servers/{name}/reconnect",
      "/mermaide/v1/mcp/servers/{name}/sign-in",
      "/mermaide/v1/mcp/meter",
      "/mermaide/v1/mcp/starter",
      "/mermaide/v1/mcp/starter/install",
      "/mermaide/v1/mcp/oauth/callback",
      "/mermaide/v1/egress/log",
      "/mermaide/v1/network",
    ].sort());
    expect(doc).toMatchObject({
      paths: {
        "/mermaide/v1/usage": {
          get: {
            parameters: expect.arrayContaining([
              expect.objectContaining({ name: "group", in: "query", required: true }),
              expect.objectContaining({ name: "from", in: "query", required: false }),
            ]),
          },
        },
      },
    });
  });
});

/** Open the SSE stream and read from it until a needle shows up. */
async function openStream(headers: Record<string, string> = {}) {
  const controller = new AbortController();
  const response = await authed(`${base}/v1/event`, { signal: controller.signal, headers });
  const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
  const stream = {
    response,
    text: "",
    async readUntil(needle: string) {
      while (!stream.text.includes(needle)) {
        const { value, done } = await reader.read();
        if (done) throw new Error(`stream ended before ${needle}`);
        stream.text += value;
      }
    },
    close: () => controller.abort(),
  };
  return stream;
}

const createSessions = async (count: number) => {
  for (let i = 0; i < count; i++) await client().call("createSession", { body: {} });
};

describe("SSE stream", () => {
  it("sends server.connected with the epoch, then each event with id <epoch>-<seq>", async () => {
    const stream = await openStream();
    expect(stream.response.headers.get("content-type")).toBe("text/event-stream; charset=utf-8");
    await stream.readUntil("event: server.connected");
    const created = await client().call("createSession", { body: {} });
    await stream.readUntil("event: session.created");
    await stream.readUntil("}\n\n");
    const epoch = engine.events.epoch;
    expect(stream.text.startsWith(`id: ${epoch}-0\nevent: server.connected\n`)).toBe(true);
    expect(stream.text).toContain(`"epoch":"${epoch}"`);
    const frame = stream.text.slice(stream.text.indexOf(`id: ${epoch}-1`));
    expect(frame.startsWith(`id: ${epoch}-1\nevent: session.created\n`)).toBe(true);
    const data = /data: (.+)\n/.exec(frame)?.[1];
    expect(EventEnvelope.parse(JSON.parse(data ?? "null"))).toMatchObject({ seq: 1, type: "session.created", data: { sessionId: created.ok ? created.value.id : "" } });
    stream.close();
  });

  it("replays events after Last-Event-ID, then continues live", async () => {
    await createSessions(3);
    const epoch = engine.events.epoch;
    const stream = await openStream({ "last-event-id": `${epoch}-1` });
    await stream.readUntil(`id: ${epoch}-3\nevent: session.created`);
    expect(stream.text).not.toContain(`id: ${epoch}-1\nevent: session.created`);
    expect(stream.text.indexOf(`id: ${epoch}-2\nevent: session.created`)).toBeGreaterThan(0);
    expect(stream.text.indexOf(`id: ${epoch}-2\nevent: session.created`)).toBeLessThan(stream.text.indexOf(`id: ${epoch}-3\nevent: session.created`));
    await createSessions(1);
    await stream.readUntil(`id: ${epoch}-4\nevent: session.created`);
    expect(stream.text).not.toContain("server.reset");
    stream.close();
  });

  it("replays nothing when the client is up to date", async () => {
    await createSessions(2);
    const stream = await openStream({ "last-event-id": `${engine.events.epoch}-2` });
    await stream.readUntil("event: server.connected");
    await createSessions(1);
    await stream.readUntil(`id: ${engine.events.epoch}-3\nevent: session.created`);
    expect(stream.text.match(/event: session\.created/g)).toHaveLength(1);
    stream.close();
  });

  it("sends server.reset when the buffer no longer holds the gap, the id is from another Core, or it's malformed", async () => {
    engine = await start({ eventCapacity: 2 });
    await createSessions(4);
    const epoch = engine.events.epoch;
    const cases: [string, string][] = [
      [`${epoch}-1`, "gap"],
      ["00000000-3", "other_core"],
      ["nonsense", "malformed"],
      [`${epoch}-99`, "malformed"],
    ];
    for (const [lastEventId, reason] of cases) {
      const stream = await openStream({ "last-event-id": lastEventId });
      await stream.readUntil("event: server.reset");
      await stream.readUntil("}\n\n");
      const data = /event: server.reset\ndata: (.+)\n/.exec(stream.text)?.[1];
      expect(StreamReset.parse(JSON.parse(data ?? "null"))).toEqual({ reason, epoch, oldestSeq: 3, lastSeq: 4 });
      expect(stream.text).not.toContain("event: session.created");
      expect(stream.text).toContain(`id: ${epoch}-4\nevent: server.reset`);
      stream.close();
    }
  });
});

describe("fillPath", () => {
  it("fills and encodes path parameters, and refuses missing ones", () => {
    expect(fillPath("/v1/sessions/:id", { id: "a/b c" })).toBe("/v1/sessions/a%2Fb%20c");
    expect(() => fillPath("/v1/sessions/:id", {})).toThrow('Missing path parameter "id"');
  });
});

describe("client typing", () => {
  it("requires params and bodies exactly where routes declare them", () => {
    const c = client();
    // @ts-expect-error getSession needs params
    void c.call("getSession", {}).catch(() => {});
    // @ts-expect-error health takes no body
    void c.call("health", { body: {} }).catch(() => {});
    // @ts-expect-error getUsage needs a query
    void c.call("getUsage", {}).catch(() => {});
    expect(true).toBe(true);
  });
});

/** Answers every model call with the same events; `hold` keeps the stream open until aborted. */
const fixedModel = (events: readonly ModelEvent[], hold = false): ModelClient => ({
  async *stream(_request, signal) {
    for (const event of events) yield event;
    if (hold) await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
  },
});

const waitFor = async (check: () => Promise<boolean>): Promise<void> => {
  for (let i = 0; i < 200; i++) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("timed out");
};

describe("turn routes", () => {
  it("returns 503 when no model provider is configured", async () => {
    const session = await client().call("createSession", { body: {} });
    if (!session.ok) throw new Error("session");
    expect(await client().call("createTurn", { params: { id: session.value.id }, body: { prompt: "hi" } })).toEqual({
      ok: false,
      error: { status: 503, code: "unavailable", message: "No model provider is configured" },
    });
  });

  it("creates a turn, runs it, and lists and gets it", async () => {
    const engine = await start({ model: fixedModel([{ type: "text-delta", text: "hello" }, { type: "finish", reason: "stop" }]) });
    const session = await client().call("createSession", { body: {} });
    if (!session.ok) throw new Error("session");
    const created = await client().call("createTurn", { params: { id: session.value.id }, body: { prompt: "hi", operationKey: "k1" } });
    expect(created).toMatchObject({ ok: true, value: { state: "queued", prompt: "hi", operationKey: "k1", ordinal: 1 } });
    if (!created.ok) return;
    await engine.turns.whenIdle();
    expect(await client().call("getTurn", { params: { id: created.value.id } })).toMatchObject({ ok: true, value: { state: "completed", step: 1 } });
    expect(await client().call("listTurns", { params: { id: session.value.id } })).toMatchObject({ ok: true, value: { turns: [{ id: created.value.id }] } });
    expect(await client().call("createTurn", { params: { id: session.value.id }, body: { prompt: "hi", operationKey: "k1" } })).toMatchObject({ ok: true, value: { id: created.value.id } });
    expect(await client().call("createTurn", { params: { id: session.value.id }, body: { prompt: "bye", operationKey: "k1" } })).toMatchObject({ ok: false, error: { status: 409, code: "conflict" } });
    expect(await client().call("abortTurn", { params: { id: created.value.id } })).toMatchObject({ ok: false, error: { status: 409, code: "conflict" } });
  });

  it("aborts a running turn and resumes it", async () => {
    const engine = await start({ model: fixedModel([{ type: "text-delta", text: "working" }], true), limits: { maxQueuedTurnsPerSession: 1 } });
    const session = await client().call("createSession", { body: {} });
    if (!session.ok) throw new Error("session");
    const created = await client().call("createTurn", { params: { id: session.value.id }, body: { prompt: "long job" } });
    if (!created.ok) throw new Error("turn");
    expect(await client().call("createTurn", { params: { id: session.value.id }, body: { prompt: "another" } })).toMatchObject({ ok: false, error: { status: 429, code: "too_many_requests" } });
    await waitFor(async () => {
      const turn = await client().call("getTurn", { params: { id: created.value.id } });
      return turn.ok && turn.value.state === "calling_model";
    });
    expect((await client().call("abortTurn", { params: { id: created.value.id } })).ok).toBe(true);
    await engine.turns.whenIdle();
    expect(await client().call("getTurn", { params: { id: created.value.id } })).toMatchObject({ ok: true, value: { state: "interrupted", error: "Aborted by user" } });
    expect(await client().call("resumeTurn", { params: { id: created.value.id } })).toMatchObject({ ok: true, value: { state: "preparing" } });
  });

  it("returns 404 for unknown and malformed turn and approval ids, and 409 for a review that isn't pending", async () => {
    const missingTurn = TurnId.parse("trn_00000000000000000000000000");
    expect(await client().call("getTurn", { params: { id: missingTurn } })).toMatchObject({ ok: false, error: { status: 404 } });
    expect((await authed(`${base}/v1/turns/nope`)).status).toBe(404);
    const missingApproval = ApprovalId.parse(`apr_${"0".repeat(32)}`);
    expect(await client().call("answerApproval", { params: { id: missingApproval }, body: { decision: "allow" } })).toMatchObject({ ok: false, error: { status: 404 } });
    expect(await client().call("completeReview", { params: { id: missingTurn }, body: { decision: "approve" } })).toMatchObject({ ok: false, error: { status: 404 } });
    const badBody = await authed(`${base}/v1/approvals/${missingApproval}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ decision: "maybe" }) });
    expect(badBody.status).toBe(400);
  });
});

describe("route groups", () => {
  it("every route is under /v1 or /mermaide/v1, and both groups are served", async () => {
    const groups = Object.values(routes).map((definition) => routeGroup(definition.path));
    expect(groups).not.toContain(undefined);
    expect(new Set(groups)).toEqual(new Set(["core", "mermaide"]));
    expect(await client().call("coreStatus", {})).toEqual({ ok: true, value: { ...STATUS, version: "1.2.3", protocol: 1 } });
  });
});

describe("secret routes", () => {
  it("store, list, and delete credentials, and never return a value", async () => {
    expect(await client().call("putSecret", { params: { name: "provider:openai" }, body: { value: "sk-live-123" } })).toEqual({ ok: true, value: { name: "provider:openai" } });
    expect(await client().call("putSecret", { params: { name: "mcp:github/org:oauth" }, body: { value: "gho_1" } })).toEqual({ ok: true, value: { name: "mcp:github/org:oauth" } });
    expect(secrets.entries.get("provider:openai")).toBe("sk-live-123");
    expect(secrets.entries.get("mcp:github/org:oauth")).toBe("gho_1");
    const listed = await authed(`${base}/mermaide/v1/secrets`);
    const text = await listed.text();
    expect(JSON.parse(text)).toEqual({ names: ["mcp:github/org:oauth", "provider:openai"] });
    expect(text).not.toContain("sk-live-123");
    expect(await client().call("deleteSecret", { params: { name: "provider:openai" } })).toEqual({ ok: true, value: { name: "provider:openai", existed: true } });
    expect(await client().call("deleteSecret", { params: { name: "provider:openai" } })).toEqual({ ok: true, value: { name: "provider:openai", existed: false } });
  });

  it("answers 423 when the keychain is locked and 503 when there is none, and writes nothing", async () => {
    secrets.failWith = LOCKED;
    expect(await client().call("putSecret", { params: { name: "provider:openai" }, body: { value: "sk" } })).toMatchObject({ ok: false, error: { status: 423, code: "locked", message: expect.stringContaining("Unlock it") } });
    secrets.failWith = MISSING;
    expect(await client().call("listSecrets", {})).toMatchObject({ ok: false, error: { status: 503, code: "unavailable", message: expect.stringContaining("never stores credentials in plain text") } });
    secrets.failWith = undefined;
    expect(secrets.entries.size).toBe(0);
  });

  it("a keychain call waiting on an OS prompt doesn't hold up other requests", async () => {
    let release = () => {};
    secrets.get = () => new Promise((resolve) => (release = () => resolve(undefined)));
    const pending = client().call("listSecrets", {});
    expect(await client().call("health", {})).toMatchObject({ ok: true });
    release();
    expect(await pending).toEqual({ ok: true, value: { names: [] } });
  });

  it("rejects bad names and empty values", async () => {
    expect((await authed(`${base}/mermaide/v1/secrets/nope`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ value: "x" }) })).status).toBe(404);
    expect(await client().call("putSecret", { params: { name: "provider:openai" }, body: { value: "" } })).toMatchObject({ ok: false, error: { status: 400 } });
  });
});

describe("catalog routes", () => {
  it("lists the effective catalog and reports a disabled feed on refresh", async () => {
    const listed = await client().call("listCatalogModels", {});
    expect(listed).toMatchObject({
      ok: true,
      value: {
        layers: ["bundled"],
        models: [
          { id: "acme/big", provider: "acme", layer: "bundled", hasCliffs: true, hasSchedule: true, price: { input: 2, output: 8 } },
          { id: "acme/fast", displayName: "Acme Fast", contextWindow: 128000, hasCliffs: false, capabilities: { tools: true, vision: false } },
        ],
      },
    });
    expect(await client().call("refreshCatalog", {})).toEqual({ ok: true, value: { status: "skipped", reason: "disabled", priceChanges: 0 } });
  });
});

describe("usage route", () => {
  const usage = (overrides: { sessionId: string; at: string; model?: string; input?: number; output?: number }) => ({
    at: overrides.at,
    sessionId: overrides.sessionId,
    turnId: "trn_00000000000000000000000001",
    step: 1,
    model: overrides.model ?? "acme/fast",
    provider: "acme",
    input: overrides.input ?? 1_000_000,
    cacheRead: 500_000,
    cacheWrite: null,
    cacheWrite5m: null,
    cacheWrite1h: null,
    output: overrides.output ?? 100_000,
    reasoning: null,
    finishReason: "stop",
    incomplete: false,
    latencyMs: 900,
    providerCostUsd: null,
    raw: null,
  });

  it("rolls up telemetry.db by model and session, filtered by time, session, and workspace", async () => {
    const { service, egress } = testCatalog();
    const a = "ses_00000000000000000000000001";
    const b = "ses_00000000000000000000000002";
    telemetry.record(priceCall({ catalog: service.catalog, usage: usage({ sessionId: a, at: "2026-09-26T10:00:00.000Z" }), workspaceHash: STATUS.workspaceHash }));
    telemetry.record(priceCall({ catalog: service.catalog, usage: usage({ sessionId: b, at: "2026-09-26T11:00:00.000Z" }), workspaceHash: "f".repeat(32) }));
    telemetry.record(priceCall({ catalog: service.catalog, usage: usage({ sessionId: b, at: "2026-09-26T12:00:00.000Z", model: "acme/unknown" }), workspaceHash: "f".repeat(32) }));
    await egress.close();

    const byModel = await client().call("getUsage", { query: { group: "model" } });
    expect(byModel).toMatchObject({
      ok: true,
      value: {
        group: "model",
        rows: [
          // 1M input × $1 + 0.5M cache reads × $0.10 + 0.1M output × $4, twice.
          { key: "acme/fast", calls: 2, incompleteCalls: 0, tokens: { input: 2_000_000, cacheRead: 1_000_000, output: 200_000 }, costUsd: { input: 2, cacheRead: 0.1, output: 0.8, total: expect.closeTo(2.9, 12) }, cacheHitRate: 1 / 3 },
          { key: "acme/unknown", calls: 1, incompleteCalls: 1, unpricedCalls: 1, costUsd: { total: 0 } },
        ],
        truncated: false,
      },
    });
    expect(await client().call("getUsage", { query: { group: "session", scope: "workspace" } })).toMatchObject({ ok: true, value: { rows: [{ key: a, calls: 1 }] } });
    expect(await client().call("getUsage", { query: { group: "session", session: b } })).toMatchObject({ ok: true, value: { rows: [{ key: b, calls: 2 }] } });
    const window = await client().call("getUsage", { query: { group: "session", from: "2026-09-26T10:30:00.000Z", to: "2026-09-26T12:00:00.000Z" } });
    expect(window).toMatchObject({ ok: true, value: { rows: [{ key: b, calls: 1, firstAt: "2026-09-26T11:00:00.000Z" }] } });
  });

  it("filters by spec and task, for cost receipts", async () => {
    const { service, egress } = testCatalog();
    const session = "ses_00000000000000000000000001";
    const priced = (at: string, specId: string | null, taskId: string | null, model?: string) => ({
      ...priceCall({ catalog: service.catalog, usage: usage({ sessionId: session, at, ...(model ? { model } : {}) }), workspaceHash: STATUS.workspaceHash }),
      specId,
      taskId,
    });
    telemetry.record(priced("2026-09-26T10:00:00.000Z", "billing", "2.7"));
    telemetry.record(priced("2026-09-26T10:01:00.000Z", "billing", "2.7", "acme/unknown"));
    telemetry.record(priced("2026-09-26T10:02:00.000Z", "billing", "2.8"));
    telemetry.record(priced("2026-09-26T10:03:00.000Z", null, null));
    await egress.close();
    expect(await client().call("getUsage", { query: { group: "model", task: "2.7" } })).toMatchObject({ ok: true, value: { rows: [{ key: "acme/fast", calls: 1 }, { key: "acme/unknown", calls: 1, unpricedCalls: 1 }] } });
    expect(await client().call("getUsage", { query: { group: "task", spec: "billing" } })).toMatchObject({ ok: true, value: { rows: [{ key: "2.7", calls: 2 }, { key: "2.8", calls: 1 }] } });
    expect(await client().call("getUsage", { query: { group: "session", spec: "none" } })).toMatchObject({ ok: true, value: { rows: [] } });
  });

  it("rejects a bad query with 400", async () => {
    expect(await client().call("getUsage", { query: { group: "week" as never } })).toMatchObject({ ok: false, error: { status: 400, code: "bad_request" } });
    expect((await authed(`${base}/mermaide/v1/usage?group=model&limit=0`)).status).toBe(400);
    expect((await authed(`${base}/mermaide/v1/usage?group=model&extra=1`)).status).toBe(400);
  });
});

describe("cache health and export routes", () => {
  const call = (at: string, overrides: { model?: string; cacheRead?: number } = {}) => ({
    at,
    sessionId: "ses_00000000000000000000000001",
    turnId: "trn_00000000000000000000000001",
    step: 1,
    model: overrides.model ?? "acme/fast",
    provider: "acme",
    input: 1000,
    cacheRead: overrides.cacheRead ?? 0,
    cacheWrite: null,
    cacheWrite5m: null,
    cacheWrite1h: null,
    output: 10,
    reasoning: null,
    finishReason: "stop",
    incomplete: false,
    latencyMs: 1000,
    providerCostUsd: null,
    raw: null,
  });

  it("warns under 50% and names idle gaps past the cache lifetime", async () => {
    const { service, egress } = testCatalog();
    // A warm call, then two calls each after a 10-minute gap: the cache expired in between.
    for (const [at, cacheRead] of [["2026-09-26T10:00:00.000Z", 1000], ["2026-09-26T10:10:00.000Z", 0], ["2026-09-26T10:20:00.000Z", 0]] as const) {
      telemetry.record(priceCall({ catalog: service.catalog, usage: call(at, { cacheRead }), workspaceHash: STATUS.workspaceHash }));
    }
    await egress.close();
    const health = await client().call("getCacheHealth", { query: { session: "ses_00000000000000000000000001" } });
    expect(health).toMatchObject({ ok: true, value: { calls: 3, warning: true, cause: "ttl_expiry", idleMisses: 2, switchMisses: 0 } });
    if (health.ok) expect(health.value.rate).toBeCloseTo(1000 / 4000, 12);
    expect(await client().call("getCacheHealth", { query: { session: "bad" as never } })).toMatchObject({ ok: false, error: { status: 400 } });
  });

  it("exports calls as CSV, newest first, and neutralizes spreadsheet formulas", async () => {
    const { service, egress } = testCatalog();
    telemetry.record(priceCall({ catalog: service.catalog, usage: call("2026-09-26T10:00:00.000Z"), workspaceHash: STATUS.workspaceHash }));
    telemetry.record(priceCall({ catalog: service.catalog, usage: call("2026-09-26T11:00:00.000Z"), workspaceHash: STATUS.workspaceHash, role: "=HYPERLINK(1)" }));
    await egress.close();
    const exported = await client().call("exportUsage", { query: { from: "2026-09-26T00:00:00.000Z", to: "2026-09-27T00:00:00.000Z" } });
    expect(exported).toMatchObject({ ok: true, value: { filename: "mermaide-usage-2026-09-26-to-2026-09-27.csv", rows: 2, truncated: false } });
    const lines = exported.ok ? exported.value.csv.trimEnd().split("\r\n") : [];
    expect(lines[0]).toMatch(/^id,ts_ms,workspace_hash,session_id,turn_id,.*,cache_read_tokens,cache_write_5m,cache_write_1h,.*,cost_usd,/);
    expect(lines[1]).toContain(",2026-09-26T11:00:00.000Z,");
    expect(lines[1]).toContain(",'=HYPERLINK(1),");
    expect(lines).toHaveLength(3);
    expect(await client().call("exportUsage", { query: { limit: 1 } })).toMatchObject({ ok: true, value: { rows: 1, truncated: true } });
  });
});

describe("provider, preset, and role routes", () => {
  /** A provider API that lists two models for the right key, and 401 for anything else. */
  async function modelServer() {
    const seen: string[] = [];
    const server = createHttpServer((req, res) => {
      seen.push(`${req.method} ${req.url} ${req.headers.authorization ?? ""}`);
      const ok = req.headers.authorization === "Bearer sk-good";
      res.writeHead(ok ? 200 : 401, { "content-type": "application/json" });
      res.end(JSON.stringify(ok ? { object: "list", data: [{ id: "fast" }, { id: "big" }] } : { error: { message: "bad key" } }));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    return { seen, url: `http://127.0.0.1:${port}/v1`, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
  }

  it("lists providers with where their credentials come from, never the keys", async () => {
    const listed = await client().call("listProviders", {});
    expect(listed).toMatchObject({
      ok: true,
      value: {
        providers: [
          { id: "acme", name: "Acme", credential: "missing", secretName: "provider:acme", env: ["ACME_API_KEY"], models: 2, local: false },
          { id: "local", name: "Local", credential: "not_needed", local: true, models: 0 },
        ],
      },
    });
    await client().call("putSecret", { params: { name: "provider:acme" }, body: { value: "sk-secret" } });
    const after = await client().call("listProviders", {});
    expect(after.ok && after.value.providers[0]?.credential).toBe("keychain");
    expect(JSON.stringify(after)).not.toContain("sk-secret");
  });

  it("checks a key by listing the provider's models, and reports a missing, rejected, or locked key", async () => {
    const api = await modelServer();
    try {
      await start({}, { version: 1, providers: { acme: { name: "Acme", sdk: "openai-compatible", api: api.url } }, models: { "acme/fast": { price: { input: 1, output: 1 } } } });
      expect(await client().call("checkProvider", { params: { id: "acme" } })).toEqual({ ok: true, value: { status: "failed", reason: "no_key", message: "No key for Acme yet." } });
      await client().call("putSecret", { params: { name: "provider:acme" }, body: { value: "sk-good" } });
      expect(await client().call("checkProvider", { params: { id: "acme" } })).toEqual({ ok: true, value: { status: "ok", models: 2, sample: ["fast", "big"], catalogMatches: ["acme/fast"] } });
      expect(api.seen).toEqual(["GET /v1/models Bearer sk-good"]);
      await client().call("putSecret", { params: { name: "provider:acme" }, body: { value: "sk-bad" } });
      expect(await client().call("checkProvider", { params: { id: "acme" } })).toMatchObject({ ok: true, value: { status: "failed", reason: "unauthorized" } });
      secrets.failWith = LOCKED;
      expect(await client().call("checkProvider", { params: { id: "acme" } })).toMatchObject({ ok: false, error: { status: 423, code: "locked" } });
      secrets.failWith = undefined;
      expect(await client().call("checkProvider", { params: { id: "nope" } })).toMatchObject({ ok: false, error: { status: 404 } });
    } finally {
      await api.close();
    }
  });

  it("applies a preset to models.yaml, keeping the rest of the file, and resolves each role to a usable model", async () => {
    const path = join(catalogDir, "models.yaml");
    writeFileSync(path, "# my settings\nversion: 1\nroles:\n  default: [acme/big] # old\nmodels:\n  acme/fast: { displayName: Mine }\n");
    expect(await client().call("listPresets", {})).toMatchObject({ ok: true, value: { presets: [{ id: "balanced", label: "Balanced" }, { id: "budget" }] } });
    const applied = await client().call("putRoles", { body: { preset: "balanced" } });
    expect(applied).toEqual({ ok: true, value: { roles: { default: ["acme/fast"], backend: ["acme/big", "acme/fast"] }, resolved: { default: null, backend: null } } });
    const text = readFileSync(path, "utf8");
    expect(text).toContain("# my settings");
    expect(text).toContain("displayName: Mine");
    expect(text).toContain("backend: [ acme/big, acme/fast ]");
    // Windows has no POSIX modes (stat reports 0o666); there the user's profile ACL keeps it private.
    if (process.platform !== "win32") expect(statSync(path).mode & 0o777).toBe(0o600);
    await client().call("putSecret", { params: { name: "provider:acme" }, body: { value: "sk" } });
    expect(await client().call("getRoles", {})).toMatchObject({ ok: true, value: { resolved: { default: "acme/fast", backend: "acme/big" } } });
    expect(await client().call("putRoles", { body: { roles: { default: ["acme/missing"] } } })).toMatchObject({ ok: false, error: { status: 400, message: expect.stringContaining("acme/missing") } });
    expect(await client().call("putRoles", { body: { preset: "nope" } })).toMatchObject({ ok: false, error: { status: 404 } });
    expect(readFileSync(path, "utf8")).toBe(text);
  });
});
