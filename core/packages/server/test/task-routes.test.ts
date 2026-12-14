// Task 5.5: the spec task runner behind its routes, on a real engine (scripted model, the test
// write tool, the permission policy), real hooks, and the verifier running project.json's
// commands under the OS sandbox: a run through the routes with its mermaide.task events and
// receipt, a second run refused while one runs, stop, an unconfirmed project.json that blocks
// the verifier with a task card (and a retry from that card once it's confirmed), 404, 400, 409,
// and 503 answers, and the Host, Origin, and token checks. POSIX shell lines, so skipped on
// Windows (backlog: the verifier under PowerShell).
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { Engine, estimateTokens, policyToolPolicy } from "@mermaide/engine";
import { CommandRunner, HookEngine, HookService } from "@mermaide/hooks";
import { Keychain } from "@mermaide/keychain";
import { environmentLookup, floorContext, initShellParser, PolicyEngine, Redactor, SecretReferences } from "@mermaide/policy";
import { ProjectService } from "@mermaide/project";
import { createClient, TASK_EVENT, TaskEvent, type EventEnvelope } from "@mermaide/protocol";
import { ProviderDirectory } from "@mermaide/providers";
import { profileFromFloors, Sandbox } from "@mermaide/sandbox";
import { SpecEngine, TaskRunner, Verifier } from "@mermaide/specs";
import { createSessionStore, createTurnStore, migrate, openDatabase } from "@mermaide/storage";
import { openTelemetryStore } from "@mermaide/telemetry";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { memoryBackend } from "../../keychain/test/support/memory.ts";
import { call, ScriptedModel, stop, text, toolCalls, untilAborted, type ScriptStep } from "../../engine/test/support/scripted.ts";
import { writeFileTool } from "../../engine/test/support/write-tool.ts";
import { createServer, listenLoopback } from "../src/index.ts";
import { testCatalog } from "./support/catalog.ts";

const TOKEN = "test-token-0123456789-abcdefghijklmnopqrstuv";
// On Linux the sandbox gives every process a private /tmp, so the workspaces live under home there.
const base = realpathSync.native(mkdtempSync(path.join(process.platform === "linux" ? homedir() : tmpdir(), "mermaide-task-routes-")));
afterAll(() => rmSync(base, { recursive: true, force: true }));
const sandbox = await Sandbox.detect();
beforeAll(async () => {
  await initShellParser();
});
const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const SPEC = ".mermaide/specs/demo";
const TASKS = "# Implementation Plan\n\n- [ ] 1. Value\n  - [ ] 1.1 Write the value to `src/value.txt`\n    - _Requirements: 1.1_\n- [ ] 2. Notes\n  - [ ] 2.1 Write `docs/notes.md`\n    - _Requirements: 1.1_\n";
const PROJECT = `${JSON.stringify({ version: 1, build: "sh scripts/build.sh", test: "sh scripts/test.sh" }, null, 2)}\n`;
const PERMISSIONS = ["version: 1", "rules:", "  - { kind: shell, pattern: 'sh scripts/*', decision: allow }", "  - { kind: write, pattern: 'src/**', decision: allow }", "  - { kind: write, pattern: 'docs/**', decision: allow }"].join("\n");

const write = (id: string, file: string, content: string): ScriptStep => [call(id, "write", { path: file, content }), toolCalls];
const done = (message = "Done."): ScriptStep => [text(message), stop];
/** A step that waits for `gate` before it writes. */
const gated = (gate: Promise<void>, step: ScriptStep): ScriptStep => () =>
  (async function* () {
    await gate;
    if (Array.isArray(step)) yield* step;
  })();

let count = 0;
async function start(options: { readonly script?: readonly ScriptStep[]; readonly project?: "confirmed" | "unconfirmed"; readonly withTasks?: boolean } = {}) {
  const root = path.join(base, `t${(count += 1)}`);
  const ws = path.join(root, "ws");
  const temp = path.join(root, "tmp");
  for (const dir of [path.join(ws, "scripts"), path.join(ws, "src"), path.join(ws, SPEC), path.join(ws, ".mermaide/specs/draft"), temp]) mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(ws, "scripts", "build.sh"), 'echo "build ok"\n');
  writeFileSync(path.join(ws, "scripts", "test.sh"), 'if [ -f src/value.txt ] && ! grep -q 42 src/value.txt; then echo "expected 42" >&2; exit 1; fi\necho "tests ok"\n');
  for (const script of ["build.sh", "test.sh"]) chmodSync(path.join(ws, "scripts", script), 0o755);
  writeFileSync(path.join(ws, ".mermaide", "permissions.yaml"), `${PERMISSIONS}\n`);
  writeFileSync(path.join(ws, SPEC, "requirements.md"), "# Requirements\n\n### Requirement 1: Value\n\n#### Acceptance Criteria\n1. THE Demo SHALL keep 42 in src/value.txt.\n");
  writeFileSync(path.join(ws, SPEC, "tasks.md"), TASKS);
  const state = (phase: string) => `${JSON.stringify({ version: 1, workflow: "requirements-first", phase, approvals: { requirements: null, design: null, tasks: null } }, null, 2)}\n`;
  writeFileSync(path.join(ws, SPEC, "spec.json"), state("executing"));
  // A spec whose tasks aren't approved yet.
  writeFileSync(path.join(ws, ".mermaide/specs/draft", "requirements.md"), "# Requirements\n");
  writeFileSync(path.join(ws, ".mermaide/specs/draft", "spec.json"), state("requirements"));
  const project = new ProjectService({ workspace: ws, trustFile: path.join(root, "data", "project.json") });
  if (options.project === "unconfirmed") writeFileSync(path.join(ws, ".mermaide", "project.json"), PROJECT);
  else project.save({ text: PROJECT, baseSha256: null });

  const git = { defaultBranches: () => ["main"], currentBranch: () => "feature" };
  const policy = await PolicyEngine.create({ workspace: ws, userConfigDir: path.join(root, "user"), home: path.join(root, "home"), git, tempDirs: [temp] });
  const floors = floorContext({ workspace: ws, tempDirs: [temp], git });
  const redactor = new Redactor();
  const runner = new CommandRunner({ sandbox, profile: () => profileFromFloors(floors, { toolCaches: false }), secrets: new SecretReferences({ lookups: [environmentLookup({})], known: redactor }), env: { PATH: process.env.PATH, HOME: process.env.HOME } });
  const db = openDatabase(":memory:");
  migrate(db);
  const model = new ScriptedModel(options.script ?? []);
  const engine = new Engine({ sessions: createSessionStore(db), turns: createTurnStore(db), model, tools: [writeFileTool(ws)], policy: policyToolPolicy(policy), delay: async () => undefined });
  const events: TaskEvent[] = [];
  engine.events.subscribe((event: EventEnvelope) => {
    if (event.type === TASK_EVENT) events.push(TaskEvent.parse(event.data));
  });
  const specs = new SpecEngine({ workspace: ws, host: engine });
  const hooks = new HookService({ engine: new HookEngine({ items: () => [], workspace: ws, run: (input) => runner.run(input), redact: (value) => redactor.redact(value).text }), workspace: ws, attention: engine.turns });
  const verifier = new Verifier({ workspace: ws, project, policy, run: (input) => runner.run(input), redact: (value) => redactor.redact(value).text });
  const tasks = new TaskRunner({ workspace: ws, host: engine, specs, verifier, hooks, estimate: estimateTokens, onEvent: (event) => engine.events.emit({ type: TASK_EVENT, data: event }) });
  const { service: catalog, egress, dir } = testCatalog();
  const telemetry = openTelemetryStore(":memory:");
  const keychain = new Keychain({ backend: memoryBackend() });
  const providers = new ProviderDirectory({ catalog: catalog.catalog, keychain, egress, env: {} });
  const app = createServer({ engine, version: "1.2.3", token: TOKEN, status: { pid: 1, workspace: ws, workspaceHash: "0".repeat(32), startedAt: "2026-09-29T12:00:00.000Z" }, secrets: keychain, catalog, telemetry, providers, specs, project, ...(options.withTasks === false ? {} : { tasks }) });
  const url = `http://127.0.0.1:${await listenLoopback(app, 0)}`;
  cleanups.push(async () => {
    tasks.close();
    await tasks.idle();
    specs.close();
    await app.close();
    await engine.close();
    await egress.close();
    telemetry.close();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const client = createClient({ baseUrl: url, token: TOKEN });
  /** Resolves when an event with this reason has come (after `from` events). */
  const until = async (reason: TaskEvent["reason"], from = 0) => {
    for (let i = 0; i < 1000 && !events.slice(from).some((event) => event.reason === reason); i++) await new Promise((resolve) => setTimeout(resolve, 10));
    expect(events.slice(from).map((event) => event.reason)).toContain(reason);
  };
  const box = (id: string) => new RegExp(`- \\[(.)\\] ${id.replace(".", "\\.")}[ .]`).exec(readFileSync(path.join(ws, SPEC, "tasks.md"), "utf8"))?.[1];
  return { ws, engine, model, project, client, url, events, until, box };
}

describe.skipIf(process.platform === "win32")("the task runner's routes", () => {
  it("runs a task: 202 with the run state, 409 for a second run, then the events, the receipt, and the idle state", async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const h = await start({ script: [gated(gate, write("w1", "src/value.txt", "42\n")), done("Wrote it.")] });
    const started = await h.client.call("runSpecTask", { params: { id: "demo", task: "1.1" }, query: {}, body: { maxAttempts: 2 } });
    expect(started).toEqual({ ok: true, value: { id: "demo", root: ".mermaide/specs", mode: "task", current: null, queue: ["1.1"], graphProblem: null } });
    // One run per spec at a time.
    expect(await h.client.call("runAllSpecTasks", { params: { id: "demo" }, query: {}, body: {} })).toMatchObject({ ok: false, error: { status: 409, message: expect.stringContaining("already running tasks") } });
    await h.until("attempt");
    expect(await h.client.call("getSpecRun", { params: { id: "demo" }, query: {} })).toMatchObject({ ok: true, value: { mode: "task", current: { task: "1.1", attempt: 1 }, queue: [] } });
    release();
    await h.until("ended");

    const sessionId = h.model.requests[0]?.sessionId;
    expect(h.events).toEqual([
      { id: "demo", root: ".mermaide/specs", reason: "started", mode: "task", task: "1.1", sessionId, model: null },
      { id: "demo", root: ".mermaide/specs", reason: "attempt", task: "1.1", sessionId, turnId: expect.any(String), attempt: 1, maxAttempts: 2 },
      { id: "demo", root: ".mermaide/specs", reason: "verified", task: "1.1", sessionId, attempt: 1, verification: "passed", failedChecks: [] },
      { id: "demo", root: ".mermaide/specs", reason: "finished", task: "1.1", sessionId, outcome: "passed", attempts: 1, attentionId: null, receiptSaved: true },
      { id: "demo", root: ".mermaide/specs", reason: "ended", outcome: "done", failedTask: null },
    ]);
    expect(h.box("1.1")).toBe("x");
    const receipts = await h.client.call("listTaskReceipts", { params: { id: "demo" }, query: { task: "1.1" } });
    expect(receipts).toMatchObject({ ok: true, value: { receipts: [{ spec: "demo", task: "1.1", outcome: "passed", sessionId, attempts: 1, maxAttempts: 2, verification: "passed", changedFiles: ["src/value.txt"] }] } });
    const checks = receipts.ok ? receipts.value.receipts[0]?.attemptResults[0]?.checks.map((check) => [check.name, check.status]) : [];
    expect(checks).toEqual([
      ["build", "passed"],
      ["test", "passed"],
      ["typecheck", "skipped"],
      ["lint", "skipped"],
    ]);
    expect(await h.client.call("listTaskReceipts", { params: { id: "demo" }, query: { task: "2.1" } })).toEqual({ ok: true, value: { receipts: [] } });
    expect(await h.client.call("getSpecRun", { params: { id: "demo" }, query: {} })).toEqual({ ok: true, value: { id: "demo", root: ".mermaide/specs", mode: null, current: null, queue: [], graphProblem: null } });
    expect(await h.client.call("stopSpecTasks", { params: { id: "demo" }, query: {} })).toMatchObject({ ok: true, value: { stopped: false, run: { mode: null } } });
  });

  it("stops Run all through the route: the turn stops, the task goes back, and the run ends stopped", async () => {
    const h = await start({ script: [(_request, signal) => (async function* () {
      await untilAborted(signal);
    })()] });
    expect(await h.client.call("runAllSpecTasks", { params: { id: "demo" }, query: {}, body: {} })).toMatchObject({ ok: true, value: { mode: "all", queue: ["1.1", "2.1"] } });
    await h.until("attempt");
    expect(h.box("1.1")).toBe("-");
    expect(await h.client.call("stopSpecTasks", { params: { id: "demo" }, query: {} })).toMatchObject({ ok: true, value: { stopped: true } });
    await h.until("stopped");
    expect(h.events.map((event) => event.reason)).toEqual(["started", "attempt", "finished", "stopped"]);
    expect(h.events.at(-1)).toEqual({ id: "demo", root: ".mermaide/specs", reason: "stopped", task: "1.1" });
    expect(h.box("1.1")).toBe(" ");
    expect(await h.client.call("getSpecRun", { params: { id: "demo" }, query: {} })).toMatchObject({ ok: true, value: { mode: null } });
    expect(await h.client.call("listTaskReceipts", { params: { id: "demo" }, query: {} })).toMatchObject({ ok: true, value: { receipts: [{ task: "1.1", outcome: "stopped" }] } });
  });

  it("blocks the verifier on an unconfirmed project.json with a task card; retry from the card runs it again once it's confirmed", async () => {
    const h = await start({ project: "unconfirmed", script: [write("w1", "src/value.txt", "42\n"), done(), done("Checked again.")] });
    expect(await h.client.call("runSpecTask", { params: { id: "demo", task: "1.1" }, query: {}, body: {} })).toMatchObject({ ok: true });
    await h.until("ended");
    expect(h.events.map((event) => event.reason)).toEqual(["started", "attempt", "verified", "finished", "ended"]);
    expect(h.events[2]).toMatchObject({ reason: "verified", verification: "blocked", failedChecks: [] });
    const finished = h.events[3];
    expect(finished).toMatchObject({ reason: "finished", outcome: "blocked", attempts: 1, attentionId: expect.any(String) });
    expect(h.events[4]).toMatchObject({ reason: "ended", outcome: "stopped_on_failure", failedTask: "1.1" });
    // Nothing ran: no check at all.
    const receipts = await h.client.call("listTaskReceipts", { params: { id: "demo" }, query: {} });
    expect(receipts).toMatchObject({ ok: true, value: { receipts: [{ outcome: "blocked", verification: "failed", reason: expect.stringContaining("project.json"), attemptResults: [{ verification: "blocked", checks: [] }] }] } });
    expect(h.box("1.1")).toBe(" ");
    const cards = await h.client.call("listAttention", { query: {} });
    expect(cards).toMatchObject({ ok: true, value: { attention: [{ kind: "task", detail: { spec: "demo", task: "1.1", outcome: "blocked" }, options: [{ id: "retry" }, { id: "dismiss" }] }] } });
    const card = cards.ok ? cards.value.attention[0] : undefined;
    expect(card?.id).toBe(finished?.reason === "finished" ? finished.attentionId : null);

    // The user confirms the file, then answers the card.
    const current = h.project.state().current;
    h.project.save({ text: current?.text ?? "", baseSha256: current?.sha256 ?? null });
    const from = h.events.length;
    expect(await h.client.call("answerAttention", { params: { id: card?.id ?? "" }, body: { optionId: "retry" } })).toMatchObject({ ok: true, value: { status: "answered" } });
    await h.until("ended", from);
    expect(h.events.slice(from).map((event) => [event.reason, "outcome" in event ? event.outcome : null])).toEqual([
      ["started", null],
      ["attempt", null],
      ["verified", null],
      ["finished", "passed"],
      ["ended", "done"],
    ]);
    // The same session.
    expect(h.events[from]).toMatchObject({ reason: "started", sessionId: h.events[0]?.reason === "started" ? h.events[0].sessionId : "" });
    expect(h.box("1.1")).toBe("x");
    expect(await h.client.call("listTaskReceipts", { params: { id: "demo" }, query: { task: "1.1" } })).toMatchObject({ ok: true, value: { receipts: [{ outcome: "blocked" }, { outcome: "passed", verification: "passed" }] } });
  });

  it("answers 404, 400, 409, and 503", async () => {
    const h = await start();
    const status = async (result: Promise<{ ok: boolean; error?: { status: number } }>) => {
      const settled = await result;
      return settled.ok ? 200 : (settled.error?.status ?? 0);
    };
    // Unknown spec or task: 404, like a malformed id.
    expect(await status(h.client.call("runSpecTask", { params: { id: "nope", task: "1.1" }, query: {}, body: {} }))).toBe(404);
    expect(await status(h.client.call("runSpecTask", { params: { id: "demo", task: "9.9" }, query: {}, body: {} }))).toBe(404);
    expect(await status(h.client.call("runAllSpecTasks", { params: { id: "nope" }, query: {}, body: {} }))).toBe(404);
    expect(await status(h.client.call("getSpecRun", { params: { id: "nope" }, query: {} }))).toBe(404);
    expect(await status(h.client.call("stopSpecTasks", { params: { id: "nope" }, query: {} }))).toBe(404);
    expect(await status(h.client.call("listTaskReceipts", { params: { id: "nope" }, query: {} }))).toBe(404);
    const headers = { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" };
    expect((await fetch(`${h.url}/mermaide/v1/specs/demo/tasks/not-a-task/run`, { method: "POST", headers, body: "{}" })).status).toBe(404);
    // A bad body or query: 400.
    expect((await fetch(`${h.url}/mermaide/v1/specs/demo/tasks/1.1/run`, { method: "POST", headers, body: JSON.stringify({ maxAttempts: 0 }) })).status).toBe(400);
    expect((await fetch(`${h.url}/mermaide/v1/specs/demo/tasks/run-all`, { method: "POST", headers, body: JSON.stringify({ parallel: true }) })).status).toBe(400);
    expect((await fetch(`${h.url}/mermaide/v1/specs/demo/receipts?task=x`, { headers })).status).toBe(400);
    // Tasks not approved yet: 409.
    expect(await h.client.call("runAllSpecTasks", { params: { id: "draft" }, query: {}, body: {} })).toMatchObject({ ok: false, error: { status: 409, message: expect.stringContaining("approve tasks.md") } });
    expect(h.events).toEqual([]);
    // A Core without the runner: 503.
    const without = await start({ withTasks: false });
    expect(await status(without.client.call("runAllSpecTasks", { params: { id: "demo" }, query: {}, body: {} }))).toBe(503);
    expect(await status(without.client.call("listTaskReceipts", { params: { id: "demo" }, query: {} }))).toBe(503);
  });

  it("refuses requests without the token, from a foreign Origin, or with a foreign Host", async () => {
    const h = await start();
    const host = new URL(h.url).host;
    const send = (method: "GET" | "POST", route: string, headers: Readonly<Record<string, string>>) =>
      new Promise<number>((resolve, reject) => {
        const request = httpRequest(`${h.url}${route}`, { method, headers: { ...(method === "POST" ? { "content-type": "application/json" } : {}), ...headers } }, (response) => {
          response.resume();
          resolve(response.statusCode ?? 0);
        });
        request.on("error", reject);
        request.end(method === "POST" ? "{}" : undefined);
      });
    const routes: readonly (readonly ["GET" | "POST", string])[] = [
      ["POST", "/mermaide/v1/specs/demo/tasks/1.1/run"],
      ["POST", "/mermaide/v1/specs/demo/tasks/run-all"],
      ["POST", "/mermaide/v1/specs/demo/tasks/stop"],
      ["GET", "/mermaide/v1/specs/demo/run"],
      ["GET", "/mermaide/v1/specs/demo/receipts"],
    ];
    for (const [method, route] of routes) {
      expect(await send(method, route, { host }), route).toBe(401);
      expect(await send(method, route, { host, authorization: `Bearer ${TOKEN}`, origin: "https://evil.example" }), route).toBe(403);
      expect(await send(method, route, { host: "evil.example", authorization: `Bearer ${TOKEN}` }), route).toBe(403);
    }
    expect(h.events).toEqual([]);
    expect(h.engine.listSessions()).toHaveLength(0);
    expect(h.box("1.1")).toBe(" ");
  });
});
