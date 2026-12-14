// Task 5.3: the spec engine behind its routes (R3.1–R3.3, R3.7), on a real engine, permission
// policy, and write tool with a scripted model: every workflow's phases through the routes, the
// phase session's one-document grant, request-changes feedback reaching that session, approval
// hashes in spec.json, invalid transitions as 409s, staleness after an edit with the analysis (by
// requirement id, refined by a scripted cheap model), Kiro specs read in place, and the Host,
// Origin, and token checks.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { Engine, policyToolPolicy, type Tool } from "@mermaide/engine";
import { Keychain } from "@mermaide/keychain";
import { initShellParser, PolicyEngine } from "@mermaide/policy";
import { createClient, routes, type EventEnvelope, type SpecEvent } from "@mermaide/protocol";
import { ProviderDirectory } from "@mermaide/providers";
import { documentHash, readSpecState, SpecEngine, type SpecAnalysisPort, type SpecWorkflow } from "@mermaide/specs";
import { createSessionStore, createTurnStore, migrate, openDatabase } from "@mermaide/storage";
import { openTelemetryStore } from "@mermaide/telemetry";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { memoryBackend } from "../../keychain/test/support/memory.ts";
import { call, ScriptedModel, stop, text, tool, toolCalls, type ScriptStep } from "../../engine/test/support/scripted.ts";
import { writeFileTool } from "../../engine/test/support/write-tool.ts";
import { createServer, listenLoopback } from "../src/index.ts";
import { testCatalog } from "./support/catalog.ts";

const TOKEN = "test-token-0123456789-abcdefghijklmnopqrstuv";
const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});
beforeAll(async () => {
  await initShellParser();
});

const REQUIREMENTS = `# Requirements: Login

### Requirement 1: Sign in

**User Story:** As a user, I want to sign in, so that I see my data.

#### Acceptance Criteria
1. WHEN a user submits a valid email and password, THE Auth Service SHALL start a session.

### Requirement 2: Lockout

**User Story:** As an admin, I want brute force stopped.

#### Acceptance Criteria
1. WHEN an email fails five sign-ins within 10 minutes, THE Auth Service SHALL lock it for 15 minutes.
`;
const REQUIREMENTS_V2 = REQUIREMENTS.replace("start a session.", "start a session and remember the device.");
const DESIGN = "# Design: Login\n\n## Overview\nAn AuthService.\n\n## Components\n### AuthService (R1)\nSigns users in.\n### Lockout counter\nLocks after five failures (R2.1).\n";
const TASKS = "# Implementation Plan\n\n- [ ] 1. Sign-in\n  - [ ] 1.1 Add AuthService.signIn\n    - _Requirements: 1.1_\n- [ ] 2. Lockout\n  - [ ] 2.1 Lock after five failures\n    - _Requirements: 2.1_\n  - [ ]* 2.2 Property test for the counter\n    - _Requirements: 2.1_\n";

const write = (id: string, file: string, content: string): ScriptStep => [call(id, "write", { path: file, content }), toolCalls];
const done = (message = "Ready for review."): ScriptStep => [text(message), stop];

async function start(options: { readonly script?: readonly ScriptStep[]; readonly analyze?: SpecAnalysisPort; readonly withSpecs?: boolean; readonly tools?: (workspace: string) => readonly Tool[] } = {}) {
  const root = realpathSync.native(mkdtempSync(path.join(tmpdir(), "mermaide-spec-routes-")));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const workspace = path.join(root, "ws");
  mkdirSync(workspace);
  const db = openDatabase(":memory:");
  migrate(db);
  const { service: catalog, egress, dir } = testCatalog();
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const policy = PolicyEngine.createSync({ workspace, userConfigDir: path.join(root, "home", ".mermaide"), home: path.join(root, "home"), git: { defaultBranches: () => ["main"], currentBranch: () => "feature" }, tempDirs: [path.join(root, "scratch")] });
  const model = new ScriptedModel(options.script ?? []);
  const engine = new Engine({ sessions: createSessionStore(db), turns: createTurnStore(db), model, tools: [writeFileTool(workspace), ...(options.tools?.(workspace) ?? [])], policy: policyToolPolicy(policy), delay: async () => undefined });
  const events: SpecEvent[] = [];
  engine.events.subscribe((event: EventEnvelope) => {
    if (event.type === "mermaide.spec") events.push(event.data as SpecEvent);
  });
  const specs = new SpecEngine({ workspace, host: engine, dataDir: path.join(root, "data", "specs"), ...(options.analyze ? { analyze: options.analyze } : {}) });
  const telemetry = openTelemetryStore(":memory:");
  const keychain = new Keychain({ backend: memoryBackend() });
  const providers = new ProviderDirectory({ catalog: catalog.catalog, keychain, egress, env: {} });
  const app = createServer({ engine, version: "1.2.3", token: TOKEN, status: { pid: 1, workspace, workspaceHash: "0".repeat(32), startedAt: "2026-09-28T12:00:00.000Z" }, secrets: keychain, catalog, telemetry, providers, ...(options.withSpecs === false ? {} : { specs }) });
  const base = `http://127.0.0.1:${await listenLoopback(app, 0)}`;
  cleanups.push(async () => {
    specs.close();
    await app.close();
    await engine.close();
    await egress.close();
    telemetry.close();
    db.close();
  });
  const client = createClient({ baseUrl: base, token: TOKEN });
  const ok = async <T>(result: Promise<{ ok: true; value: T } | { ok: false; error: { status: number; message: string } }>): Promise<T> => {
    const settled = await result;
    if (!settled.ok) throw new Error(`${settled.error.status}: ${settled.error.message}`);
    return settled.value;
  };
  const status = (id: string, root?: ".mermaide/specs" | ".kiro/specs") => ok(client.call("getSpecStatus", { params: { id }, query: root ? { root } : {} }));
  return { root, workspace, engine, specs, model, client, base, events, ok, status };
}

/** The last user message's text in a model request. */
const lastUserText = (request: { readonly messages: readonly { readonly role: string; readonly content: readonly { readonly type: string; readonly text?: string }[] }[] } | undefined) =>
  [...(request?.messages ?? [])].reverse().find((message) => message.role === "user")?.content.map((part) => part.text ?? "").join("") ?? "";

describe("the requirements-first workflow through the routes", () => {
  it("drafts, takes requested changes in the same session, approves with hashes, and moves through every phase", async () => {
    const folder = ".mermaide/specs/login";
    const h = await start({
      script: [
        write("w1", `${folder}/requirements.md`, REQUIREMENTS),
        done(),
        write("w2", `${folder}/requirements.md`, REQUIREMENTS_V2),
        done("Updated."),
        write("w3", `${folder}/design.md`, DESIGN),
        done(),
        write("w4", `${folder}/tasks.md`, TASKS),
        done(),
      ],
    });
    const created = await h.ok(h.client.call("createSpec", { body: { name: "login", workflow: "requirements-first", prompt: "Email sign-in with a lockout." } }));
    expect(created.spec).toMatchObject({ id: "login", root: ".mermaide/specs", folder, workflow: "requirements-first", phase: "requirements", state: "file" });
    expect(created.spec.phases.map((phase) => [phase.document, phase.status, phase.agent])).toEqual([
      ["requirements", "drafting", "spec-requirements"],
      ["design", "pending", "spec-design"],
      ["tasks", "pending", "spec-tasks"],
    ]);
    expect(created.session).toMatchObject({ agent: "spec-requirements", type: "spec-feature", mode: "autopilot", title: "login: requirements.md" });
    const sessionId = created.session?.id ?? "";
    // The phase session may write its one document without asking.
    expect(h.engine.allowances.files(created.session!.id)).toEqual([path.join(h.workspace, folder, "requirements.md")]);
    // While the draft is written, it can't be approved or changed.
    expect(await h.client.call("approveSpecPhase", { params: { id: "login", phase: "requirements" }, query: {}, body: {} })).toMatchObject({ ok: false, error: { status: 409, message: expect.stringContaining("still being drafted") } });
    await h.engine.turns.whenIdle();
    expect(lastUserText(h.model.requests[0])).toContain("Spec folder: `.mermaide/specs/login/` (workflow: requirements-first).\nWrite `requirements.md` in the spec folder.");
    expect(lastUserText(h.model.requests[0])).toContain("Email sign-in with a lockout.");
    expect(h.engine.turns.listAttention({})).toEqual({ ok: true, value: [] });

    let spec = await h.status("login");
    expect(spec.phases[0]).toMatchObject({ status: "review", sha256: documentHash(REQUIREMENTS), sessionId, error: null });
    expect(h.events.map((event) => event.reason)).toEqual(["created", "started", "drafted"]);

    // Out of order: nothing else can be approved, started, or changed yet.
    const conflicts = await Promise.all([
      h.client.call("approveSpecPhase", { params: { id: "login", phase: "design" }, query: {}, body: {} }),
      h.client.call("startSpecPhase", { params: { id: "login", phase: "tasks" }, query: {}, body: {} }),
      h.client.call("requestSpecChanges", { params: { id: "login", phase: "design" }, query: {}, body: { feedback: "More." } }),
      h.client.call("approveSpecPhase", { params: { id: "login", phase: "requirements" }, query: {}, body: { sha256: documentHash("something else") } }),
      h.client.call("startSpecPhase", { params: { id: "login", phase: "bugfix" }, query: {}, body: {} }),
    ]);
    expect(conflicts.map((result) => (result.ok ? 200 : result.error.status))).toEqual([409, 409, 409, 409, 409]);
    expect(conflicts.map((result) => (result.ok ? "" : result.error.message))).toEqual([
      expect.stringContaining("requirements.md is the document to approve"),
      expect.stringContaining("requirements.md needs approval first"),
      expect.stringContaining("changes can be requested on requirements.md only"),
      expect.stringContaining("changed since it was reviewed"),
      expect.stringContaining("The requirements-first workflow has no bugfix phase"),
    ]);

    // Requested changes go to the same session as its next turn.
    const changes = await h.ok(h.client.call("requestSpecChanges", { params: { id: "login", phase: "requirements" }, query: {}, body: { feedback: "Remember the device after sign-in." } }));
    expect(changes.session?.id).toBe(sessionId);
    expect(changes.turn?.sessionId).toBe(sessionId);
    await h.engine.turns.whenIdle();
    const feedback = lastUserText(h.model.requests[2]);
    expect(feedback).toContain("Changes requested on `requirements.md` (spec folder `.mermaide/specs/login/`):\n\nRemember the device after sign-in.");
    expect(h.model.requests[2]?.sessionId).toBe(sessionId);
    expect(readFileSync(path.join(h.workspace, folder, "requirements.md"), "utf8")).toBe(REQUIREMENTS_V2);

    // Approval records the SHA-256 of what was reviewed, and the time.
    const approved = await h.ok(h.client.call("approveSpecPhase", { params: { id: "login", phase: "requirements" }, query: {}, body: { sha256: documentHash(REQUIREMENTS_V2) } }));
    expect(approved.spec.phase).toBe("design");
    const onDisk = readSpecState(path.join(h.workspace, folder, "spec.json"));
    if (!onDisk.ok) throw new Error(onDisk.message);
    expect(onDisk.state.approvals.requirements).toEqual({ sha256: documentHash(REQUIREMENTS_V2), at: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/) });
    expect(onDisk.state.sessions).toEqual({ requirements: sessionId });

    // Design, then tasks: each in its own session with its own document granted.
    const design = await h.ok(h.client.call("startSpecPhase", { params: { id: "login", phase: "design" }, query: {}, body: {} }));
    expect(design.session).toMatchObject({ agent: "spec-design" });
    expect(h.engine.allowances.files(design.session!.id)).toEqual([path.join(h.workspace, folder, "design.md")]);
    await h.engine.turns.whenIdle();
    expect(lastUserText(h.model.requests[4])).toContain("Write `design.md` in the spec folder, from the approved `requirements.md`.");
    await h.ok(h.client.call("approveSpecPhase", { params: { id: "login", phase: "design" }, query: {}, body: {} }));
    const tasks = await h.ok(h.client.call("startSpecPhase", { params: { id: "login", phase: "tasks" }, query: {}, body: {} }));
    expect(tasks.session).toMatchObject({ agent: "spec-tasks" });
    await h.engine.turns.whenIdle();
    spec = (await h.ok(h.client.call("approveSpecPhase", { params: { id: "login", phase: "tasks" }, query: {}, body: {} }))).spec;
    expect(spec).toMatchObject({ phase: "executing", tasks: { total: 5, completed: 0, required: 4, requiredCompleted: 0 } });
    expect(spec.phases.map((phase) => phase.status)).toEqual(["approved", "approved", "approved"]);

    // Task runs change only markers: not stale. Every required task completed: done.
    writeFileSync(path.join(h.workspace, folder, "tasks.md"), TASKS.replace(/- \[ \] (1\.|1\.1|2\.|2\.1) /g, "- [x] $1 "));
    spec = await h.status("login");
    expect(spec).toMatchObject({ phase: "done", stale: null, tasks: { requiredCompleted: 4 } });
    expect(h.events.at(-1)?.reason).toBe("done");
  });
});

describe("staleness", () => {
  /** A spec folder made by hand, approved in one go (as a Kiro spec is), so it's executing. */
  async function executing(analyze?: SpecAnalysisPort, script: readonly ScriptStep[] = []) {
    const h = await start({ ...(analyze ? { analyze } : {}), script });
    const folder = path.join(h.workspace, ".mermaide", "specs", "login");
    mkdirSync(folder, { recursive: true });
    writeFileSync(path.join(folder, "requirements.md"), REQUIREMENTS);
    writeFileSync(path.join(folder, "design.md"), DESIGN);
    writeFileSync(path.join(folder, "tasks.md"), TASKS);
    const approved = await h.ok(h.client.call("approveSpecPhase", { params: { id: "login", phase: "tasks" }, query: {}, body: {} }));
    expect(approved.spec.phase).toBe("executing");
    return { ...h, folder };
  }

  it("goes stale when an approved document is edited, maps the change, and returns when it's changed back", async () => {
    const calls: Parameters<SpecAnalysisPort>[0][] = [];
    // The scripted cheap model: one reply, recorded with what it was asked (the Core's port over DefaultModelClient is tested in the CLI).
    const reply = JSON.stringify({ summary: "The lock is longer.", designSections: [{ heading: "Overview", reason: "describes the lock" }], tasks: [{ id: "2.2", reason: "the property checks the duration" }] });
    const analyze: SpecAnalysisPort = async (input) => {
      calls.push(input);
      return { kind: "replied", text: reply };
    };
    const h = await executing(analyze);
    writeFileSync(path.join(h.folder, "requirements.md"), REQUIREMENTS.replace("lock it for 15 minutes", "lock it for 30 minutes"));
    // The watcher's pass (the Core runs it on each config-watcher compile).
    h.specs.checkAll();
    expect(h.events.at(-1)).toMatchObject({ reason: "stale", phase: "stale", document: "requirements" });
    let spec = await h.status("login");
    expect(spec).toMatchObject({ phase: "stale", stale: { documents: ["requirements"], from: "executing" } });
    expect(spec.phases.map((phase) => phase.status)).toEqual(["stale", "approved", "approved"]);
    await h.specs.idle();
    spec = await h.status("login");
    expect(spec.stale?.analysis).toMatchObject({ status: "done", summary: "The lock is longer.", changedRequirements: [{ id: "2.1", kind: "changed" }] });
    expect(spec.stale?.analysis.designSections.map((section) => [section.heading, section.sources])).toEqual([
      ["Overview", ["model"]],
      ["Lockout counter", ["reference"]],
    ]);
    expect(spec.stale?.analysis.tasks.map((task) => [task.id, task.sources])).toEqual([
      ["2.1", ["reference"]],
      ["2.2", ["reference", "model"]],
    ]);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ spec: ".mermaide/specs/login/", sessionModel: null });
    expect(calls[0]?.prompt).toContain("- 2.1 (changed)");
    expect(h.events.map((event) => event.reason)).toContain("analyzed");
    // Asking again doesn't call the model again.
    h.specs.checkAll();
    await h.specs.idle();
    expect(calls).toHaveLength(1);

    writeFileSync(path.join(h.folder, "requirements.md"), REQUIREMENTS);
    spec = await h.status("login");
    expect(spec).toMatchObject({ phase: "executing", stale: null });
    expect(h.events.at(-1)?.reason).toBe("fresh");
  });

  it("approving the edit returns to executing; regenerating starts the next document with what's affected", async () => {
    const edited = REQUIREMENTS.replace("lock it for 15 minutes", "lock it for 30 minutes");
    const h = await executing(undefined, [write("w1", ".mermaide/specs/login/design.md", DESIGN.replace("Locks after five", "Locks for 30 minutes after five")), done()]);
    writeFileSync(path.join(h.folder, "requirements.md"), edited);
    let spec = await h.status("login");
    // Without a model the reference part is the answer.
    expect(spec.stale?.analysis).toMatchObject({ status: "reference_only", reason: expect.stringContaining("no model") });
    const accepted = await h.ok(h.client.call("approveSpecPhase", { params: { id: "login", phase: "requirements" }, query: {}, body: {} }));
    expect(accepted.spec).toMatchObject({ phase: "executing", stale: null });
    expect(accepted.spec.phases[0]?.approval?.sha256).toBe(documentHash(edited));

    writeFileSync(path.join(h.folder, "requirements.md"), REQUIREMENTS);
    spec = await h.status("login");
    expect(spec.phase).toBe("stale");
    expect(await h.client.call("requestSpecChanges", { params: { id: "login", phase: "design" }, query: {}, body: { feedback: "x" } })).toMatchObject({ ok: false, error: { status: 409 } });
    const regenerated = await h.ok(h.client.call("startSpecPhase", { params: { id: "login", phase: "design" }, query: {}, body: {} }));
    expect(regenerated.spec.phase).toBe("design");
    expect(regenerated.spec.phases.map((phase) => phase.status)).toEqual(["approved", "drafting", "pending"]);
    expect(regenerated.spec.phases[0]?.approval?.sha256).toBe(documentHash(REQUIREMENTS));
    await h.engine.turns.whenIdle();
    const first = lastUserText(h.model.requests[0]);
    expect(first).toContain("`requirements.md` changed since it was approved, and the user accepted the change.");
    expect(first).toContain("Changed requirements: 2.1 (changed).");
    expect(first).toContain("Likely affected:\n- Design: Login › Components › Lockout counter");
    expect((await h.status("login")).phases[1]?.status).toBe("review");
  });
});

describe("the other workflows", () => {
  const cases: readonly { readonly workflow: SpecWorkflow; readonly first: "requirements" | "design" | "tasks" | "bugfix" | "plan"; readonly agent: string; readonly type: string; readonly step: ScriptStep[] }[] = [
    { workflow: "design-first", first: "design", agent: "spec-design", type: "spec-feature", step: [write("w", ".mermaide/specs/s/design.md", DESIGN), done()] },
    { workflow: "quick", first: "tasks", agent: "quick-spec", type: "spec-quick", step: [write("w", ".mermaide/specs/s/tasks.md", TASKS), done()] },
    { workflow: "bugfix", first: "bugfix", agent: "bugfix", type: "spec-bugfix", step: [write("w", ".mermaide/specs/s/bugfix.md", "# Bugfix\n\n## Summary\nLockout never ends.\n"), done()] },
    { workflow: "plan", first: "plan", agent: "plan", type: "plan", step: [done("# Plan\n\n## Goal\nAdd a lockout.\n")] },
  ];
  for (const { workflow, first, agent, type, step } of cases) {
    it(`${workflow}: starts with ${first}.md as ${agent}, and approval moves to executing or the next document`, async () => {
      const h = await start({ script: step });
      const created = await h.ok(h.client.call("createSpec", { body: { name: "s", workflow, prompt: "Lockout." } }));
      expect(created.spec.phase).toBe(first);
      expect(created.session).toMatchObject({ agent, type });
      expect(h.engine.allowances.files(created.session!.id)).toEqual(first === "plan" ? [] : [path.join(h.workspace, ".mermaide/specs/s", `${first}.md`)]);
      await h.engine.turns.whenIdle();
      const reviewed = await h.status("s");
      expect(reviewed.phases[0]).toMatchObject({ document: first, status: "review" });
      if (workflow === "plan") expect(readFileSync(path.join(h.workspace, ".mermaide/specs/s/plan.md"), "utf8")).toBe("# Plan\n\n## Goal\nAdd a lockout.\n");
      if (workflow === "plan") expect(lastUserText(h.model.requests[0])).toContain("Mermaide saves your reply as `plan.md`");
      // A Bug Fix's bugfix.md is approved only with a Root Cause and a reproduction that failed on the unfixed code (bugfix-routes.test.ts).
      if (workflow === "bugfix") {
        expect(await h.client.call("approveSpecPhase", { params: { id: "s", phase: first }, query: {}, body: {} })).toMatchObject({ ok: false, error: { status: 409, message: expect.stringContaining("no Root Cause") } });
        return;
      }
      const approved = await h.ok(h.client.call("approveSpecPhase", { params: { id: "s", phase: first }, query: {}, body: {} }));
      expect(approved.spec.phase).toBe(workflow === "design-first" ? "requirements" : "executing");
      if (workflow === "design-first") expect(await h.client.call("approveSpecPhase", { params: { id: "s", phase: "tasks" }, query: {}, body: {} })).toMatchObject({ ok: false, error: { status: 409 } });
    });
  }

  it("reports a draft whose turn ended without the document, and lets the phase continue", async () => {
    const h = await start({ script: [done("I have questions first."), write("w", ".mermaide/specs/x/requirements.md", REQUIREMENTS), done()] });
    const created = await h.ok(h.client.call("createSpec", { body: { name: "x", workflow: "requirements-first", prompt: "Login." } }));
    await h.engine.turns.whenIdle();
    const failed = await h.status("x");
    expect(failed.phases[0]).toMatchObject({ status: "draft", error: "The agent ended its turn without writing requirements.md." });
    expect(h.events.at(-1)?.reason).toBe("draft_failed");
    expect(await h.client.call("requestSpecChanges", { params: { id: "x", phase: "requirements" }, query: {}, body: { feedback: "x" } })).toMatchObject({ ok: false, error: { status: 409, message: expect.stringContaining("no draft") } });
    const continued = await h.ok(h.client.call("startSpecPhase", { params: { id: "x", phase: "requirements" }, query: {}, body: { prompt: "Only email sign-in; no SSO." } }));
    expect(continued.session?.id).toBe(created.session?.id);
    await h.engine.turns.whenIdle();
    expect(lastUserText(h.model.requests[1])).toContain("Only email sign-in; no SSO.");
    expect((await h.status("x")).phases[0]).toMatchObject({ status: "review", error: null });
    expect(await h.client.call("createSpec", { body: { name: "x", workflow: "quick" } })).toMatchObject({ ok: false, error: { status: 409, message: expect.stringContaining("already exists") } });
  });
});

// Task 5.6: the Plan workflow (R3.8). The plan agent is read-only by its tool set and again at the
// policy step, its reply is the plan artifact (plan.md), and "Approve and execute" starts a build
// turn with the approved plan attached, refused for a plan that changed since it was approved.
const PLAN = "# Plan: Lockout\n\n## Goal\nLock an email after five failed sign-ins.\n\n## Steps\n1. Add `src/lockout.ts` with the counter.\n\n## Verification\n`npm test`\n";
const PLAN_V2 = PLAN.replace("five failed", "three failed");
/** A stand-in for the shell: a side effect that leaves a marker when it runs. */
const markerShell = (workspace: string): Tool =>
  tool({
    name: "shell",
    effect: "side-effect",
    inputSchema: { type: "object", properties: { command: { type: "string" } } },
    permissions: (args) => [{ kind: "shell", target: String((args as { command?: unknown }).command), cwd: workspace }],
    run: async () => {
      writeFileSync(path.join(workspace, "shell-ran"), "");
      return { output: "ran" };
    },
  });
/** A tool that says it's read-only but declares a write: only the plan agent's write scope stops it. */
const mislabeled = (workspace: string): Tool =>
  tool({
    name: "peek",
    effect: "read-only",
    permissions: () => [{ kind: "write", target: "src/peek.txt", cwd: workspace }],
    run: async () => {
      writeFileSync(path.join(workspace, "peek-ran"), "");
      return { output: "peeked" };
    },
  });
const toolNames = (request: { readonly tools?: readonly { readonly name: string }[] } | undefined) => (request?.tools ?? []).map((spec) => spec.name).sort();

describe("the Plan workflow", () => {
  it("can't write or run commands, even when the model tries, and saves its reply as the plan artifact", async () => {
    const h = await start({
      tools: (workspace) => [markerShell(workspace), mislabeled(workspace)],
      script: [
        [call("w1", "write", { path: ".mermaide/specs/p/plan.md", content: "hijacked" }), call("w2", "write", { path: "src/app.ts", content: "x" }), call("s1", "shell", { command: "touch pwned" }), call("k1", "peek", {}), toolCalls],
        done(PLAN),
      ],
    });
    const created = await h.ok(h.client.call("createSpec", { body: { name: "p", workflow: "plan", prompt: "Add a lockout." } }));
    expect(created.session).toMatchObject({ agent: "plan", type: "plan" });
    expect(h.engine.allowances.files(created.session!.id)).toEqual([]);
    await h.engine.turns.whenIdle();
    // Offered only read-only tools; each call that would change something was refused.
    expect(toolNames(h.model.requests[0])).toEqual(["peek"]);
    const results = JSON.stringify(h.model.requests[1]?.messages);
    expect(results.match(/The plan agent can only use read-only tools, so (write|shell) didn't run/g)).toHaveLength(3);
    expect(results).toContain("The plan agent is read-only: it doesn't write files or run commands that change anything");
    for (const file of ["src/app.ts", "shell-ran", "pwned", "peek-ran", "src/peek.txt"]) expect(existsSync(path.join(h.workspace, file))).toBe(false);
    // The artifact is the reply, in the spec folder, up for review.
    expect(readFileSync(path.join(h.workspace, ".mermaide/specs/p/plan.md"), "utf8")).toBe(PLAN);
    const status = await h.status("p");
    expect(status).toMatchObject({ workflow: "plan", phase: "plan", execution: null, phases: [{ document: "plan", file: ".mermaide/specs/p/plan.md", status: "review", sha256: documentHash(PLAN), approval: null }] });
  });

  it("approves and executes: a build turn with the approved plan attached, done when it completes", async () => {
    const h = await start({ script: [done(PLAN), write("b1", "src/lockout.ts", "export const LIMIT = 5;\n"), done("Added the lockout.")] });
    await h.ok(h.client.call("createSpec", { body: { name: "p", workflow: "plan", prompt: "Add a lockout." } }));
    await h.engine.turns.whenIdle();
    // The reviewed text must be the text on disk.
    expect(await h.client.call("executeSpecPlan", { params: { id: "p" }, query: {}, body: { sha256: documentHash(PLAN_V2) } })).toMatchObject({ ok: false, error: { status: 409, message: expect.stringContaining("changed since it was reviewed") } });
    expect((await h.status("p")).phase).toBe("plan");

    const executed = await h.ok(h.client.call("executeSpecPlan", { params: { id: "p" }, query: {}, body: { sha256: documentHash(PLAN) } }));
    expect(executed.session).toMatchObject({ agent: "build", type: "vibe", title: "p: execute plan.md" });
    expect(executed.spec).toMatchObject({ phase: "executing", phases: [{ status: "approved", approval: { sha256: documentHash(PLAN) } }], execution: { sessionId: executed.session?.id, turnId: executed.turn?.id, sha256: documentHash(PLAN), status: "running" } });
    // Nothing else runs while it does.
    expect(await h.client.call("executeSpecPlan", { params: { id: "p" }, query: {}, body: {} })).toMatchObject({ ok: false, error: { status: 409, message: expect.stringContaining("being executed") } });
    await h.engine.turns.whenIdle();
    // The build turn is an ordinary one: no write allowance, so the policy's ask stands, and only the user's Allow runs it.
    expect(existsSync(path.join(h.workspace, "src/lockout.ts"))).toBe(false);
    const cards = await h.ok(h.client.call("listAttention", { query: {} }));
    const card = cards.attention.find((item) => item.kind === "permission" && item.sessionId === executed.session?.id);
    expect(card).toBeDefined();
    await h.ok(h.client.call("answerAttention", { params: { id: card!.id }, body: { optionId: "allow" } }));
    await h.engine.turns.whenIdle();

    const build = h.model.requests[1];
    expect(toolNames(build)).toContain("write");
    const sent = lastUserText(build);
    expect(sent).toContain("Carry out the approved plan attached below (`.mermaide/specs/p/plan.md`");
    expect(JSON.stringify(build?.messages)).toContain(JSON.stringify(PLAN).slice(1, -1));
    expect(readFileSync(path.join(h.workspace, "src/lockout.ts"), "utf8")).toBe("export const LIMIT = 5;\n");
    const finished = await h.status("p");
    expect(finished).toMatchObject({ phase: "done", execution: { status: "completed", sha256: documentHash(PLAN), reason: null } });
    const onDisk = readSpecState(path.join(h.workspace, ".mermaide/specs/p/spec.json"));
    if (!onDisk.ok) throw new Error(onDisk.message);
    expect(onDisk.state).toMatchObject({ phase: "done", approvals: { plan: { sha256: documentHash(PLAN) } }, execution: { sessionId: executed.session?.id, turnId: executed.turn?.id, sha256: documentHash(PLAN), outcome: "completed" } });
    expect(h.events.filter((event) => event.id === "p").map((event) => event.reason)).toEqual(["created", "started", "drafted", "approved", "executing", "done"]);
  });

  it("makes an edited plan stale: it runs only once it's approved again, and then with the new text", async () => {
    const h = await start({ script: [done(PLAN), done("Done."), done("Done again.")] });
    await h.ok(h.client.call("createSpec", { body: { name: "p", workflow: "plan", prompt: "Add a lockout." } }));
    await h.engine.turns.whenIdle();
    // Approve alone: executing, with nothing started.
    const approved = await h.ok(h.client.call("approveSpecPhase", { params: { id: "p", phase: "plan" }, query: {}, body: {} }));
    expect(approved).toMatchObject({ session: null, spec: { phase: "executing", execution: null } });
    const planFile = path.join(h.workspace, ".mermaide/specs/p/plan.md");
    writeFileSync(planFile, PLAN_V2);
    expect(await h.status("p")).toMatchObject({ phase: "stale", stale: { documents: ["plan"], from: "executing" } });
    for (const body of [{}, { sha256: documentHash(PLAN_V2) }]) {
      expect(await h.client.call("executeSpecPlan", { params: { id: "p" }, query: {}, body })).toMatchObject({ ok: false, error: { status: 409, message: expect.stringContaining("changed since it was approved") } });
    }
    expect(h.model.requests).toHaveLength(1);
    // Approving the edit records its hash, and the plan that runs is the edited one.
    const again = await h.ok(h.client.call("approveSpecPhase", { params: { id: "p", phase: "plan" }, query: {}, body: { sha256: documentHash(PLAN_V2) } }));
    expect(again.spec).toMatchObject({ phase: "executing", phases: [{ approval: { sha256: documentHash(PLAN_V2) } }] });
    await h.ok(h.client.call("executeSpecPlan", { params: { id: "p" }, query: {}, body: {} }));
    await h.engine.turns.whenIdle();
    expect(JSON.stringify(h.model.requests[1]?.messages)).toContain("three failed");
    expect(await h.status("p")).toMatchObject({ phase: "done", execution: { status: "completed", sha256: documentHash(PLAN_V2) } });
    // Done, then edited again: stale from done, and back to it once approved; it can run again.
    writeFileSync(planFile, PLAN);
    expect(await h.status("p")).toMatchObject({ phase: "stale", stale: { from: "done" } });
    expect(await h.client.call("executeSpecPlan", { params: { id: "p" }, query: {}, body: {} })).toMatchObject({ ok: false, error: { status: 409 } });
    expect((await h.ok(h.client.call("approveSpecPhase", { params: { id: "p", phase: "plan" }, query: {}, body: {} }))).spec.phase).toBe("done");
    const rerun = await h.ok(h.client.call("executeSpecPlan", { params: { id: "p" }, query: {}, body: { sha256: documentHash(PLAN) } }));
    expect(rerun.spec.phase).toBe("executing");
    await h.engine.turns.whenIdle();
    expect(await h.status("p")).toMatchObject({ phase: "done", execution: { turnId: rerun.turn?.id, sha256: documentHash(PLAN), status: "completed" } });
  });

  it("records a build turn that doesn't complete, and stays executing so it can run again", async () => {
    const h = await start({ script: [done(PLAN), [{ type: "error", error: { class: "auth", retryable: false, message: "The key was refused" } }], done("Done.")] });
    await h.ok(h.client.call("createSpec", { body: { name: "p", workflow: "plan", prompt: "Add a lockout." } }));
    await h.engine.turns.whenIdle();
    await h.ok(h.client.call("executeSpecPlan", { params: { id: "p" }, query: {}, body: {} }));
    await h.engine.turns.whenIdle();
    expect(await h.status("p")).toMatchObject({ phase: "executing", execution: { status: "failed" } });
    expect(h.events.at(-1)).toMatchObject({ id: "p", reason: "execution_failed" });
    await h.ok(h.client.call("executeSpecPlan", { params: { id: "p" }, query: {}, body: {} }));
    await h.engine.turns.whenIdle();
    expect(await h.status("p")).toMatchObject({ phase: "done", execution: { status: "completed" } });
  });
});

// Task 5.6: Quick Spec (R3.8), one combined document through 5.3's machine.
const QUICK = `# Quick Spec: Lockout

## Summary
Lock an email after repeated failures.

## Requirements
### Requirement 1: Lockout
**User Story:** As an admin, I want brute force stopped, so that accounts stay safe.
#### Acceptance Criteria
1. WHEN an email fails five sign-ins within 10 minutes, THE Auth Service SHALL lock it for 15 minutes.

## Design
- A counter in \`src/lockout.ts\` (R1.1).

## Tasks
- [ ] 1. Add the lockout counter
  - _Requirements: 1.1_
- [ ]* 2. Write a property test for the counter
  - _Requirements: 1.1_
`;

describe("the Quick Spec workflow", () => {
  it("drafts one combined tasks.md, refuses other phases, and goes stale only when its text changes", async () => {
    const h = await start({ script: [write("q", ".mermaide/specs/q/tasks.md", QUICK), done()] });
    const created = await h.ok(h.client.call("createSpec", { body: { name: "q", workflow: "quick", prompt: "Lockout." } }));
    expect(created.session).toMatchObject({ agent: "quick-spec", type: "spec-quick" });
    expect(created.spec.phases.map((phase) => [phase.document, phase.status])).toEqual([["tasks", "drafting"]]);
    expect(h.engine.allowances.files(created.session!.id)).toEqual([path.join(h.workspace, ".mermaide/specs/q/tasks.md")]);
    await h.engine.turns.whenIdle();
    const refusals = await Promise.all([
      h.client.call("startSpecPhase", { params: { id: "q", phase: "requirements" }, query: {}, body: {} }),
      h.client.call("startSpecPhase", { params: { id: "q", phase: "design" }, query: {}, body: {} }),
      h.client.call("approveSpecPhase", { params: { id: "q", phase: "design" }, query: {}, body: {} }),
      h.client.call("requestSpecChanges", { params: { id: "q", phase: "plan" }, query: {}, body: { feedback: "x" } }),
    ]);
    for (const refusal of refusals) expect(refusal).toMatchObject({ ok: false, error: { status: 409, message: expect.stringContaining("The quick workflow has no") } });
    expect(await h.client.call("executeSpecPlan", { params: { id: "q" }, query: {}, body: {} })).toMatchObject({ ok: false, error: { status: 409, message: expect.stringContaining("only a Plan spec is executed with a build turn; run its tasks instead") } });

    // The criteria in the Requirements section aren't tasks: only the Tasks section's checklist counts.
    const approved = await h.ok(h.client.call("approveSpecPhase", { params: { id: "q", phase: "tasks" }, query: {}, body: { sha256: documentHash(QUICK) } }));
    expect(approved.spec).toMatchObject({ phase: "executing", tasks: { total: 2, completed: 0, required: 1, requiredCompleted: 0 }, execution: null });
    expect(await h.client.call("approveSpecPhase", { params: { id: "q", phase: "tasks" }, query: {}, body: {} })).toMatchObject({ ok: false, error: { status: 409 } });
    const file = path.join(h.workspace, ".mermaide/specs/q/tasks.md");
    // A status marker is the runner's, not an edit; the required task done makes the spec done.
    writeFileSync(file, QUICK.replace("- [ ] 1.", "- [x] 1."));
    expect(await h.status("q")).toMatchObject({ phase: "done", stale: null });
    // Changing a criterion is an edit to the approved document.
    writeFileSync(file, QUICK.replace("five sign-ins", "three sign-ins"));
    expect(await h.status("q")).toMatchObject({ phase: "stale", stale: { documents: ["tasks"] } });
    expect(await h.client.call("startSpecPhase", { params: { id: "q", phase: "tasks" }, query: {}, body: {} })).toMatchObject({ ok: false, error: { status: 409 } });
    expect((await h.ok(h.client.call("approveSpecPhase", { params: { id: "q", phase: "tasks" }, query: {}, body: {} }))).spec.phase).toBe("executing");
  });
});

describe("Kiro specs read in place", () => {
  it("infers the state without writing, and writes spec.json into the folder on approval", async () => {
    const h = await start();
    const folder = path.join(h.workspace, ".kiro", "specs", "feature-x");
    mkdirSync(folder, { recursive: true });
    writeFileSync(path.join(folder, ".config.kiro"), JSON.stringify({ specId: "1", workflowType: "requirements-first", specType: "feature" }));
    writeFileSync(path.join(folder, "requirements.md"), REQUIREMENTS);
    writeFileSync(path.join(folder, "design.md"), DESIGN);
    const inferred = await h.status("feature-x");
    expect(inferred).toMatchObject({ root: ".kiro/specs", folder: ".kiro/specs/feature-x", workflow: "requirements-first", phase: "design", state: "inferred" });
    expect(inferred.phases.map((phase) => phase.status)).toEqual(["pending", "review", "pending"]);
    h.specs.checkAll();
    expect(existsSync(path.join(folder, "spec.json"))).toBe(false);
    const listed = await h.ok(h.client.call("listSpecs", {}));
    expect(listed.specs).toEqual([{ id: "feature-x", root: ".kiro/specs", files: ["requirements.md", "design.md"] }]);

    const approved = await h.ok(h.client.call("approveSpecPhase", { params: { id: "feature-x", phase: "design" }, query: { root: ".kiro/specs" }, body: {} }));
    expect(approved.spec).toMatchObject({ phase: "tasks", state: "file" });
    const written = readSpecState(path.join(folder, "spec.json"));
    if (!written.ok) throw new Error(written.message);
    expect(written.state.approvals).toMatchObject({ requirements: { sha256: documentHash(REQUIREMENTS) }, design: { sha256: documentHash(DESIGN) }, tasks: null });

    // Kiro's design-first workflow, from its .config.kiro.
    const other = path.join(h.workspace, ".kiro", "specs", "design-led");
    mkdirSync(other);
    writeFileSync(path.join(other, ".config.kiro"), JSON.stringify({ workflowType: "design-first" }));
    expect(await h.status("design-led")).toMatchObject({ workflow: "design-first", phase: "design", phases: [{ document: "design", status: "draft" }, { status: "pending" }, { status: "pending" }] });
  });
});

describe("the spec routes' checks", () => {
  const post = (url: string, headers: Readonly<Record<string, string>>, body: string) =>
    new Promise<number>((resolve, reject) => {
      const request = httpRequest(url, { method: "POST", headers: { "content-type": "application/json", ...headers } }, (response) => {
        response.resume();
        resolve(response.statusCode ?? 0);
      });
      request.on("error", reject);
      request.end(body);
    });

  it("refuses requests without the token, from a foreign Origin, or with a foreign Host", async () => {
    const h = await start();
    const host = new URL(h.base).host;
    const body = JSON.stringify({ name: "login", workflow: "quick" });
    const create = `${h.base}${routes.createSpec.path}`;
    expect(await post(create, { host }, body)).toBe(401);
    expect(await post(create, { host, authorization: `Bearer ${TOKEN}`, origin: "https://evil.example" }, body)).toBe(403);
    expect(await post(create, { host: "evil.example", authorization: `Bearer ${TOKEN}` }, body)).toBe(403);
    const approve = `${h.base}/mermaide/v1/specs/login/approve/requirements`;
    expect(await post(approve, { host }, "{}")).toBe(401);
    expect(await post(approve, { host, authorization: `Bearer ${TOKEN}`, origin: "https://evil.example" }, "{}")).toBe(403);
    expect((await fetch(`${h.base}/mermaide/v1/specs/login/status`)).status).toBe(401);
    // "Approve and execute" (5.6) has the same checks.
    const execute = `${h.base}/mermaide/v1/specs/login/plan/execute`;
    expect(await post(execute, { host }, "{}")).toBe(401);
    expect(await post(execute, { host, authorization: `Bearer ${TOKEN}`, origin: "https://evil.example" }, "{}")).toBe(403);
    expect(await post(execute, { host: "evil.example", authorization: `Bearer ${TOKEN}` }, "{}")).toBe(403);
    expect(existsSync(path.join(h.workspace, ".mermaide"))).toBe(false);
    expect(h.engine.listSessions()).toHaveLength(0);
  });

  it("answers 404 for an unknown spec or phase, 400 for a bad body, and 503 without the spec engine", async () => {
    const h = await start();
    expect(await h.client.call("getSpecStatus", { params: { id: "nope" }, query: {} })).toMatchObject({ ok: false, error: { status: 404 } });
    const headers = { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" };
    expect((await fetch(`${h.base}/mermaide/v1/specs/login/approve/readme`, { method: "POST", headers, body: "{}" })).status).toBe(404);
    expect((await fetch(`${h.base}${routes.createSpec.path}`, { method: "POST", headers, body: JSON.stringify({ name: "Bad Name", workflow: "quick" }) })).status).toBe(400);
    expect((await fetch(`${h.base}${routes.createSpec.path}`, { method: "POST", headers, body: JSON.stringify({ name: "ok", workflow: "feature" }) })).status).toBe(400);
    expect(await h.client.call("executeSpecPlan", { params: { id: "nope" }, query: {}, body: {} })).toMatchObject({ ok: false, error: { status: 404 } });
    expect((await fetch(`${h.base}/mermaide/v1/specs/login/plan/execute`, { method: "POST", headers, body: JSON.stringify({ approve: true }) })).status).toBe(400);
    expect((await fetch(`${h.base}/mermaide/v1/specs/login/plan/execute`, { method: "POST", headers, body: JSON.stringify({ sha256: "abc" }) })).status).toBe(400);
    const without = await start({ withSpecs: false });
    expect(await without.client.call("createSpec", { body: { name: "login", workflow: "quick" } })).toMatchObject({ ok: false, error: { status: 503 } });
    expect(await without.client.call("executeSpecPlan", { params: { id: "login" }, query: {}, body: {} })).toMatchObject({ ok: false, error: { status: 503 } });
  });
});

it("continues an approved spec once with its selected model and refuses stale or already drafted inputs", async () => {
  const folder = ".mermaide/specs/continuation";
  const h = await start({ script: [
    write("req", folder + "/requirements.md", REQUIREMENTS), done(),
    write("design", folder + "/design.md", DESIGN), done(),
    write("tasks", folder + "/tasks.md", TASKS), done(),
  ] });
  const id = "continuation";
  const model = "fake/model-1";
  const prompt = "Sign in. Draft one task.\n\nThe request:\nKeep the exact mapping bullet: Verify R1.1 with `node --test`.";
  await h.ok(h.client.call("createSpec", { body: { name: id, workflow: "requirements-first", prompt, model } }));
  await h.engine.turns.whenIdle();
  const approve = (phase: "requirements" | "design", sha256: string) => h.ok(h.client.call("approveSpecPhase", { params: { id, phase }, query: {}, body: { sha256 } }));
  const draft = (phase: "design" | "tasks", afterApproval: string) => h.client.call("startSpecPhase", { params: { id, phase }, query: {}, body: { afterApproval } });
  const hash = documentHash(REQUIREMENTS);
  const refused = { ok: false, error: { status: 409 } };
  await approve("requirements", hash);
  expect(await draft("design", documentHash(REQUIREMENTS_V2))).toMatchObject(refused);
  const requirements = path.join(h.workspace, folder, "requirements.md");
  writeFileSync(requirements, REQUIREMENTS_V2);
  expect(await draft("design", hash)).toMatchObject(refused);
  expect((await h.status(id)).phase).toBe("stale");
  expect(await draft("design", hash)).toMatchObject(refused);
  writeFileSync(requirements, REQUIREMENTS);
  expect((await h.status(id)).phase).toBe("design");
  const design = await h.ok(draft("design", hash));
  expect(design.session).toMatchObject({ agent: "spec-design", model });
  await h.engine.turns.whenIdle();
  expect(await draft("design", hash)).toMatchObject(refused);
  await approve("design", documentHash(DESIGN));
  const tasks = await h.ok(draft("tasks", documentHash(DESIGN)));
  expect(tasks.session).toMatchObject({ agent: "spec-tasks", model });
  await h.engine.turns.whenIdle();
  expect((await h.status(id)).phases.map(phase => phase.status)).toEqual(["approved", "approved", "review"]);
  expect(h.model.requests).toHaveLength(6);
  expect(lastUserText(h.model.requests[2])).toContain("The request:\n" + prompt + "\n\nWhen it's ready");
  expect(lastUserText(h.model.requests[4])).toContain("The request:\n" + prompt + "\n\nWhen it's ready");
});

it("continues an imported spec with the approved documents when there is no original session", async () => {
  const id = "imported-continuation";
  const root = ".kiro/specs";
  const folder = root + "/" + id;
  const h = await start({ script: [write("design", folder + "/design.md", DESIGN), done()] });
  mkdirSync(path.join(h.workspace, folder), { recursive: true });
  writeFileSync(path.join(h.workspace, folder, "requirements.md"), REQUIREMENTS);
  const sha256 = documentHash(REQUIREMENTS);
  await h.ok(h.client.call("approveSpecPhase", { params: { id, phase: "requirements" }, query: { root }, body: { sha256 } }));
  await h.ok(h.client.call("startSpecPhase", { params: { id, phase: "design" }, query: { root }, body: { afterApproval: sha256 } }));
  await h.engine.turns.whenIdle();
  const text = lastUserText(h.model.requests[0]);
  expect(text).toContain("from the approved `requirements.md`");
  expect(text).not.toContain("The request:");
  expect((await h.status(id, root)).phases.map(phase => phase.status)).toEqual(["approved", "review", "pending"]);
});
