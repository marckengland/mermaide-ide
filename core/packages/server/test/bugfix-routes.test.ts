// Task 5.6: the Bug Fix workflow (R3.8) behind its routes, on a real engine (scripted model, the
// test write tool, the permission policy), with the reproduction and project.json's suite run as
// real commands under the OS sandbox in a fixture workspace: reproduce (it fails on the unfixed
// code, recorded) → approve bugfix.md → fix → the reproduction passes and the suite passes → done;
// a reproduction that passes before the fix is rejected, fed back, then a card; a fix that makes
// the reproduction pass but breaks the suite isn't done and gets feedback; maxAttempts running out
// raises a card; the reproduction's files are pinned (from the reproduce turns' edits and the
// command's paths), and a fix that edits or deletes one fails that attempt, while a changed
// reproduction goes back through reproduce and approval; an unconfirmed project.json blocks the
// fix; 400/404/409/503; and the Host,
// Origin, and token checks. POSIX shell lines, so skipped on Windows (backlog: the verifier under
// PowerShell).
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { Engine, policyToolPolicy, type ModelRequest } from "@mermaide/engine";
import { CommandRunner } from "@mermaide/hooks";
import { Keychain } from "@mermaide/keychain";
import { environmentLookup, floorContext, initShellParser, PolicyEngine, Redactor, SecretReferences } from "@mermaide/policy";
import { ProjectService } from "@mermaide/project";
import { BUGFIX_EVENT, BugfixEvent, BugfixState, createClient, type EventEnvelope } from "@mermaide/protocol";
import { ProviderDirectory } from "@mermaide/providers";
import { profileFromFloors, Sandbox } from "@mermaide/sandbox";
import { BugfixRunner, commandPaths, pinChanges, pinFiles, readSpecState, reproductionProblem, readBugfixDocument, SpecEngine, Verifier } from "@mermaide/specs";
import { createSessionStore, createTurnStore, migrate, openDatabase } from "@mermaide/storage";
import { openTelemetryStore } from "@mermaide/telemetry";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { memoryBackend } from "../../keychain/test/support/memory.ts";
import { call, ScriptedModel, stop, text, toolCalls, type ScriptStep } from "../../engine/test/support/scripted.ts";
import { writeFileTool } from "../../engine/test/support/write-tool.ts";
import { createServer, listenLoopback } from "../src/index.ts";
import { testCatalog } from "./support/catalog.ts";

const TOKEN = "test-token-0123456789-abcdefghijklmnopqrstuv";
// On Linux the sandbox gives every process a private /tmp, so the workspaces live under home there.
const base = realpathSync.native(mkdtempSync(path.join(process.platform === "linux" ? homedir() : tmpdir(), "mermaide-bugfix-routes-")));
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
const PROJECT = `${JSON.stringify({ version: 1, build: "sh scripts/build.sh", test: "sh scripts/test.sh" }, null, 2)}\n`;
const PERMISSIONS = [
  "version: 1",
  "rules:",
  "  - { kind: shell, pattern: 'sh scripts/*', decision: allow }",
  "  - { kind: shell, pattern: 'sh tests/*', decision: allow }",
  "  - { kind: write, pattern: 'src/**', decision: allow }",
  "  - { kind: write, pattern: 'tests/**', decision: allow }",
].join("\n");
// The project's suite: what already works (src/keep.txt) must keep working.
const TEST_SH = 'grep -q keep src/keep.txt || { echo "keep.test: expected keep in src/keep.txt" >&2; exit 1; }\necho "tests ok"\n';
// The reproduction: the bug is that src/value.txt isn't 42.
const REPRO = 'grep -q 42 src/value.txt || { echo "repro: expected 42 in src/value.txt, got $(cat src/value.txt)" >&2; exit 1; }\necho "repro ok"\n';
const PASSING_REPRO = 'echo "repro ok"\n';
const sha256 = (content: string) => createHash("sha256").update(content).digest("hex");
const bugfixDoc = (command = "sh tests/repro.sh") => `# Bugfix: The value is wrong

## Summary
src/value.txt holds 41, not 42.

## Current Behavior
1. WHEN the value is read, THE Demo returns 41.

## Expected Behavior
1. WHEN the value is read, THE Demo SHALL return 42.

## Unchanged Behavior
1. WHEN keep is read, THE Demo SHALL CONTINUE TO return keep.

## Reproduction
\`tests/repro.sh\` checks the value.
Command: \`${command}\`

## Root Cause
\`src/value.txt:1\` was written as 41.

## Fix
Write 42.
`;
const write = (id: string, file: string, content: string): ScriptStep => [call(id, "write", { path: file, content }), toolCalls];
const done = (message = "Done."): ScriptStep => [text(message), stop];
const lastUserText = (request: ModelRequest | undefined): string =>
  [...(request?.messages ?? [])]
    .reverse()
    .find((message) => message.role === "user")
    ?.content.map((part) => (part.type === "text" ? part.text : ""))
    .join("") ?? "";

let count = 0;
async function start(options: { readonly script?: readonly ScriptStep[]; readonly project?: "confirmed" | "unconfirmed"; readonly withBugfix?: boolean } = {}) {
  const root = path.join(base, `b${(count += 1)}`);
  const ws = path.join(root, "ws");
  const temp = path.join(root, "tmp");
  for (const dir of [path.join(ws, "scripts"), path.join(ws, "src"), path.join(ws, "tests"), path.join(ws, ".mermaide"), temp]) mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(ws, "scripts", "build.sh"), 'echo "build ok"\n');
  writeFileSync(path.join(ws, "scripts", "test.sh"), TEST_SH);
  for (const script of ["build.sh", "test.sh"]) chmodSync(path.join(ws, "scripts", script), 0o755);
  writeFileSync(path.join(ws, "src", "value.txt"), "41\n");
  writeFileSync(path.join(ws, "src", "keep.txt"), "keep\n");
  writeFileSync(path.join(ws, ".mermaide", "permissions.yaml"), `${PERMISSIONS}\n`);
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
  const specs = new SpecEngine({ workspace: ws, host: engine });
  const verifier = new Verifier({ workspace: ws, project, policy, run: (input) => runner.run(input), redact: (value) => redactor.redact(value).text });
  const bugfix = new BugfixRunner({ workspace: ws, host: engine, specs, verifier, onEvent: (event) => engine.events.emit({ type: BUGFIX_EVENT, data: event }) });
  // Each event as it comes, with the spec's phase in spec.json at that moment.
  const events: (BugfixEvent & { readonly phaseNow: string | null })[] = [];
  engine.events.subscribe((event: EventEnvelope) => {
    if (event.type !== BUGFIX_EVENT) return;
    const state = readSpecState(path.join(ws, SPEC, "spec.json"));
    events.push({ ...BugfixEvent.parse(event.data), phaseNow: state.ok ? state.state.phase : null });
  });
  const { service: catalog, egress, dir } = testCatalog();
  const telemetry = openTelemetryStore(":memory:");
  const keychain = new Keychain({ backend: memoryBackend() });
  const providers = new ProviderDirectory({ catalog: catalog.catalog, keychain, egress, env: {} });
  const app = createServer({ engine, version: "1.2.3", token: TOKEN, status: { pid: 1, workspace: ws, workspaceHash: "0".repeat(32), startedAt: "2026-09-29T12:00:00.000Z" }, secrets: keychain, catalog, telemetry, providers, specs, project, ...(options.withBugfix === false ? {} : { bugfix }) });
  const url = `http://127.0.0.1:${await listenLoopback(app, 0)}`;
  cleanups.push(async () => {
    bugfix.close();
    await bugfix.idle();
    specs.close();
    await app.close();
    await engine.close();
    await egress.close();
    telemetry.close();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const client = createClient({ baseUrl: url, token: TOKEN });
  /** Resolves when a `finished` event has come after `from` events. */
  const finished = async (from = 0) => {
    for (let i = 0; i < 1500 && !events.slice(from).some((event) => event.reason === "finished"); i++) await new Promise((resolve) => setTimeout(resolve, 10));
    const event = events.slice(from).find((candidate) => candidate.reason === "finished");
    expect(event).toBeDefined();
    return event?.reason === "finished" ? event : undefined;
  };
  const ok = async <T,>(result: Promise<{ ok: true; value: T } | { ok: false; error: unknown }>): Promise<T> => {
    const settled = await result;
    if (!settled.ok) throw new Error(`expected ok: ${JSON.stringify(settled.error)}`);
    return settled.value;
  };
  const state = async () => BugfixState.parse(await ok(client.call("getBugfix", { params: { id: "demo" }, query: {} })));
  const phase = async () => (await ok(client.call("getSpecStatus", { params: { id: "demo" }, query: {} }))).phase;
  const specJson = () => {
    const read = readSpecState(path.join(ws, SPEC, "spec.json"));
    if (!read.ok) throw new Error(read.message);
    return read.state;
  };
  /** A bugfix.md and its reproduction written by hand, then reproduced (no agent turn: the command runs as it is). */
  const reproduced = async (repro = REPRO) => {
    await ok(client.call("createSpec", { body: { name: "demo", workflow: "bugfix" } }));
    writeFileSync(path.join(ws, "tests", "repro.sh"), repro);
    writeFileSync(path.join(ws, SPEC, "bugfix.md"), bugfixDoc());
    await ok(client.call("reproduceBugfix", { params: { id: "demo" }, query: {}, body: {} }));
    return finished();
  };
  return { ws, engine, model, project, client, url, events, finished, ok, state, phase, specJson, reproduced };
}

describe("bugfix.md's reproduction and root cause", () => {
  it("reads the Command: line and the Root Cause, and approves only a recorded failing run of that command", () => {
    expect(readBugfixDocument(bugfixDoc())).toEqual({ command: "sh tests/repro.sh", rootCause: true });
    expect(readBugfixDocument("## Reproduction\n- **Command:** `npx vitest run a.test.ts`.\n## Root Cause\n<!-- todo -->\n")).toEqual({ command: "npx vitest run a.test.ts", rootCause: false });
    // A heading inside a code fence isn't a section.
    expect(readBugfixDocument("## Reproduction\n```\n## Root Cause\n```\nCommand: `sh x.sh`\n")).toEqual({ command: "sh x.sh", rootCause: false });
    const failed = { name: "reproduction" as const, command: "sh tests/repro.sh", scope: "full" as const, status: "failed" as const, exitCode: 1, durationMs: 1, output: "", sandboxed: false };
    const recorded = { command: "sh tests/repro.sh", sha256: "a".repeat(64), files: [], before: failed, at: "2026-09-29T12:00:00.000Z" };
    const workspace = base;
    expect(reproductionProblem({ workspace, text: bugfixDoc(), recorded })).toBeNull();
    expect(reproductionProblem({ workspace, text: bugfixDoc(), recorded: undefined })).toContain("hasn't been run on the unfixed code");
    expect(reproductionProblem({ workspace, text: bugfixDoc("sh tests/other.sh"), recorded })).toContain("hasn't been run on the unfixed code");
    expect(reproductionProblem({ workspace, text: bugfixDoc(), recorded: { ...recorded, before: { ...failed, status: "passed", exitCode: 0 } } })).toContain("passed on the unfixed code, so it doesn't reproduce the bug");
    expect(reproductionProblem({ workspace, text: bugfixDoc().replace(/Command: .*\n/, ""), recorded })).toContain("no `Command:` line");
    expect(reproductionProblem({ workspace, text: bugfixDoc().replace("## Root Cause\n`src/value.txt:1` was written as 41.\n", ""), recorded })).toContain("no Root Cause");
    // A pinned file that no longer matches (or is gone) keeps bugfix.md from being approved.
    const pinned = path.join(base, "pinned.sh");
    writeFileSync(pinned, REPRO);
    const pins = pinFiles({ workspace, files: ["pinned.sh", "missing.sh"] });
    expect(pins).toEqual([{ path: "pinned.sh", sha256: createHash("sha256").update(REPRO).digest("hex") }]);
    expect(reproductionProblem({ workspace, text: bugfixDoc(), recorded: { ...recorded, files: pins } })).toBeNull();
    writeFileSync(pinned, PASSING_REPRO);
    expect(pinChanges({ workspace, pins })).toEqual(["pinned.sh"]);
    expect(reproductionProblem({ workspace, text: bugfixDoc(), recorded: { ...recorded, files: pins } })).toContain("The reproduction's files changed since it was reproduced: pinned.sh. Restore them, or reproduce the bug again");
    rmSync(pinned);
    expect(pinChanges({ workspace, pins })).toEqual(["pinned.sh (deleted)"]);
  });

  it("finds the workspace files a command names: words, a flag's value, and read redirects, not expansions, folders, or outside paths", () => {
    const ws = path.join(base, "paths");
    mkdirSync(path.join(ws, "tests"), { recursive: true });
    for (const file of ["repro.sh", "a.test.ts", "config.json", "in.txt", "dyn.sh"]) writeFileSync(path.join(ws, "tests", file), file);
    writeFileSync(path.join(base, "outside.sh"), "outside");
    const command = 'sh tests/repro.sh && npx vitest run "tests/a.test.ts" --config=tests/config.json tests/ ../outside.sh $DIR/dyn.sh nope.sh < tests/in.txt > tests/out.txt';
    expect(commandPaths({ workspace: ws, command })).toEqual(["tests/a.test.ts", "tests/config.json", "tests/in.txt", "tests/repro.sh"]);
  });
});

describe.skipIf(process.platform === "win32")("the Bug Fix workflow's routes", () => {
  it("reproduces (fails on the unfixed code), approves the root cause, fixes, and is done only when the reproduction and the suite pass", async () => {
    const h = await start({
      script: [write("w1", "tests/repro.sh", REPRO), write("w2", `${SPEC}/bugfix.md`, bugfixDoc()), done("Reproduced; the root cause is in bugfix.md."), write("w3", "src/value.txt", "42\n"), done("Fixed.")],
    });
    await h.ok(h.client.call("createSpec", { body: { name: "demo", workflow: "bugfix" } }));
    // Approving before a reproduction ran is refused.
    const started = await h.ok(h.client.call("reproduceBugfix", { params: { id: "demo" }, query: {}, body: { prompt: "The value should be 42." } }));
    expect(started).toMatchObject({ id: "demo", phase: "bugfix", running: { stage: "reproduce", attempt: 0 }, reproduction: { command: null, recorded: null, ready: false } });
    expect(await h.client.call("fixBugfix", { params: { id: "demo" }, query: {}, body: {} })).toMatchObject({ ok: false, error: { status: 409, message: expect.stringContaining("already running its reproduce stage") } });
    const reproduced = await h.finished();
    expect(reproduced).toMatchObject({ stage: "reproduce", outcome: "passed", attempts: 1, attentionId: null, receiptSaved: true });
    const first = lastUserText(h.model.requests[0]);
    expect(first).toContain("The value should be 42.");
    expect(first).toContain("Command: `<command>`");

    // The reproduction's failing run on the unfixed code is recorded, so bugfix.md can be approved.
    const ready = await h.state();
    expect(ready.reproduction).toMatchObject({ command: "sh tests/repro.sh", rootCause: true, ready: true, problem: null, recorded: { command: "sh tests/repro.sh", before: { name: "reproduction", status: "failed", exitCode: 1, output: expect.stringContaining("expected 42 in src/value.txt, got 41") } } });
    expect(ready.receipts).toMatchObject([{ stage: "reproduce", outcome: "passed", command: "sh tests/repro.sh", before: { status: "failed" }, after: null, attemptResults: [{ attempt: 1, turn: "completed", reproduction: { status: "failed" } }] }]);
    const approved = await h.ok(h.client.call("approveSpecPhase", { params: { id: "demo", phase: "bugfix" }, query: {}, body: {} }));
    expect(approved.spec.phase).toBe("executing");
    expect(h.specJson().approvals.bugfix?.sha256).toMatch(/^[0-9a-f]{64}$/);

    const from = h.events.length;
    expect(await h.ok(h.client.call("fixBugfix", { params: { id: "demo" }, query: {}, body: {} }))).toMatchObject({ phase: "executing", running: { stage: "fix" } });
    const fixed = await h.finished(from);
    expect(fixed).toMatchObject({ stage: "fix", outcome: "passed", attempts: 1, attentionId: null, receiptSaved: true });
    // The fix ran in the bugfix agent's phase session, with the approved bugfix.md attached.
    expect(h.model.requests[3]?.sessionId).toBe(h.model.requests[0]?.sessionId);
    expect(lastUserText(h.model.requests[3])).toContain("Don't edit bugfix.md");
    expect(await h.phase()).toBe("done");
    const events = h.events.slice(from);
    expect(events.map((event) => [event.reason, event.phaseNow])).toEqual([
      ["started", "executing"],
      ["attempt", "executing"],
      ["checked", "executing"],
      ["finished", "done"],
    ]);
    expect(events[2]).toMatchObject({ reason: "checked", reproduction: "passed", verification: "passed", failedChecks: [] });
    // The receipt keeps the reproduction's before (failing) and after (passing) runs, and the suite's checks.
    const fix = (await h.state()).receipts[1];
    expect(fix).toMatchObject({ stage: "fix", outcome: "passed", command: "sh tests/repro.sh", before: { status: "failed" }, after: { status: "passed" }, changedFiles: ["src/value.txt"] });
    expect(fix?.attemptResults[0]?.checks.map((check) => [check.name, check.status])).toEqual([
      ["build", "passed"],
      ["test", "passed"],
      ["typecheck", "skipped"],
      ["lint", "skipped"],
    ]);
    expect(h.specJson().bugfix?.runs?.map((run) => [run.stage, run.outcome, run.before?.status ?? null, run.after?.status ?? null])).toEqual([
      ["reproduce", "passed", "failed", null],
      ["fix", "passed", "failed", "passed"],
    ]);
  });

  it("rejects a reproduction that passes on the unfixed code: feedback, then a card after maxAttempts, and bugfix.md stays unapproved", async () => {
    const h = await start({ script: [write("w1", "tests/repro.sh", PASSING_REPRO), write("w2", `${SPEC}/bugfix.md`, bugfixDoc()), done(), done("I couldn't make it fail.")] });
    await h.ok(h.client.call("createSpec", { body: { name: "demo", workflow: "bugfix" } }));
    await h.ok(h.client.call("reproduceBugfix", { params: { id: "demo" }, query: {}, body: { prompt: "The value should be 42.", maxAttempts: 2 } }));
    const finished = await h.finished();
    expect(finished).toMatchObject({ stage: "reproduce", outcome: "failed", attempts: 2, attentionId: expect.any(String) });
    // The pass went back to the same session as requested changes.
    expect(h.model.requests).toHaveLength(4);
    expect(h.model.requests[3]?.sessionId).toBe(h.model.requests[0]?.sessionId);
    expect(lastUserText(h.model.requests[3])).toContain("Mermaide ran the reproduction `sh tests/repro.sh` and it passed on the unfixed code, so it doesn't reproduce the bug.");
    expect(h.events.filter((event) => event.reason === "checked").map((event) => (event.reason === "checked" ? [event.reproduction, event.failedChecks] : null))).toEqual([
      ["passed", ["reproduction"]],
      ["passed", ["reproduction"]],
    ]);
    const cards = await h.ok(h.client.call("listAttention", { query: {} }));
    expect(cards.attention).toMatchObject([{ id: finished?.attentionId, kind: "bugfix", detail: { spec: "demo", stage: "reproduce", outcome: "failed", attempts: 2, maxAttempts: 2, failedChecks: ["reproduction"] }, options: [{ id: "retry" }, { id: "dismiss" }] }]);
    // Not accepted: approval says why, and the fix can't start.
    expect(await h.client.call("approveSpecPhase", { params: { id: "demo", phase: "bugfix" }, query: {}, body: {} })).toMatchObject({ ok: false, error: { status: 409, message: expect.stringContaining("passed on the unfixed code, so it doesn't reproduce the bug") } });
    expect((await h.state()).reproduction).toMatchObject({ ready: false, recorded: { before: { status: "passed" } } });
    expect(await h.phase()).toBe("bugfix");
    expect(await h.client.call("fixBugfix", { params: { id: "demo" }, query: {}, body: {} })).toMatchObject({ ok: false, error: { status: 409, message: expect.stringContaining("isn't approved yet") } });
  });

  it("isn't done when the fix makes the reproduction pass but breaks the suite: the failures go back, and the next attempt passes", async () => {
    const h = await start({ script: [write("w1", "src/value.txt", "42\n"), write("w2", "src/keep.txt", "gone\n"), done("Fixed."), write("w3", "src/keep.txt", "keep\n"), done("Restored keep.")] });
    expect(await h.reproduced()).toMatchObject({ outcome: "passed", attempts: 1 });
    // No agent turn: bugfix.md was there, so the reproduction just ran.
    expect(h.model.requests).toHaveLength(0);
    await h.ok(h.client.call("approveSpecPhase", { params: { id: "demo", phase: "bugfix" }, query: {}, body: {} }));
    const from = h.events.length;
    await h.ok(h.client.call("fixBugfix", { params: { id: "demo" }, query: {}, body: { maxAttempts: 2 } }));
    const finished = await h.finished(from);
    expect(finished).toMatchObject({ outcome: "passed", attempts: 2 });
    const checked = h.events.slice(from).filter((event) => event.reason === "checked");
    // After the first attempt the spec isn't done: the reproduction passes, the suite doesn't.
    expect(checked.map((event) => (event.reason === "checked" ? [event.reproduction, event.verification, event.failedChecks, event.phaseNow] : null))).toEqual([
      ["passed", "failed", ["test"], "executing"],
      ["passed", "passed", [], "executing"],
    ]);
    const feedback = lastUserText(h.model.requests[3]);
    expect(feedback).toContain("The reproduction `sh tests/repro.sh` passes now.");
    expect(feedback).toContain("The project's suite doesn't pass anymore");
    expect(feedback).toContain("keep.test: expected keep in src/keep.txt");
    expect(await h.phase()).toBe("done");
    const fix = (await h.state()).receipts.at(-1);
    expect(fix?.attemptResults.map((attempt) => [attempt.reproduction?.status, attempt.verification])).toEqual([
      ["passed", "failed"],
      ["passed", "passed"],
    ]);
  });

  it("pins the reproduction's files: the ones the reproduce turns wrote and the ones its command names, not the spec folder", async () => {
    const h = await start({ script: [write("w1", "tests/fixture.txt", "41\n"), write("w2", `${SPEC}/bugfix.md`, bugfixDoc()), done("Reproduced.")] });
    // tests/repro.sh is there already: the command names it, and no turn writes it.
    writeFileSync(path.join(h.ws, "tests", "repro.sh"), REPRO);
    await h.ok(h.client.call("createSpec", { body: { name: "demo", workflow: "bugfix" } }));
    await h.ok(h.client.call("reproduceBugfix", { params: { id: "demo" }, query: {}, body: { prompt: "The value should be 42." } }));
    expect(await h.finished()).toMatchObject({ stage: "reproduce", outcome: "passed" });
    const pins = [
      { path: "tests/fixture.txt", sha256: sha256("41\n") },
      { path: "tests/repro.sh", sha256: sha256(REPRO) },
    ];
    expect(h.specJson().bugfix?.reproduction?.files).toEqual(pins);
    expect((await h.state()).reproduction.recorded?.files).toEqual(pins);
  });

  it("rejects a fix that edits the reproduction to pass; the next attempt restores it, fixes the code, and passes", async () => {
    const h = await start({ script: [write("w1", "tests/repro.sh", PASSING_REPRO), done("The reproduction passes now."), write("w2", "tests/repro.sh", REPRO), write("w3", "src/value.txt", "42\n"), done("Restored the test; fixed the value.")] });
    await h.reproduced();
    expect(h.specJson().bugfix?.reproduction?.files).toEqual([{ path: "tests/repro.sh", sha256: sha256(REPRO) }]);
    await h.ok(h.client.call("approveSpecPhase", { params: { id: "demo", phase: "bugfix" }, query: {}, body: {} }));
    const from = h.events.length;
    await h.ok(h.client.call("fixBugfix", { params: { id: "demo" }, query: {}, body: { maxAttempts: 2 } }));
    expect(await h.finished(from)).toMatchObject({ stage: "fix", outcome: "passed", attempts: 2 });
    // The fix turn is told which files are pinned.
    expect(lastUserText(h.model.requests[0])).toContain("Its files are pinned by SHA-256: `tests/repro.sh`.");
    // The edited reproduction didn't run and didn't count: the attempt failed, and the feedback says why.
    const checked = h.events.slice(from).filter((event) => event.reason === "checked");
    expect(checked.map((event) => (event.reason === "checked" ? [event.reproduction, event.verification, event.failedChecks, event.phaseNow] : null))).toEqual([
      [null, null, ["reproduction"], "executing"],
      ["passed", "passed", [], "executing"],
    ]);
    const feedback = lastUserText(h.model.requests[2]);
    expect(feedback).toContain("The reproduction's files changed: tests/repro.sh; restore them — fix the code, not the test.");
    expect(feedback).toContain("they reproduce the bug again with the changed reproduction (it has to fail on the unfixed code) and approve bugfix.md again");
    expect(await h.phase()).toBe("done");
    expect((await h.state()).receipts.at(-1)?.attemptResults.map((attempt) => attempt.reproduction?.status ?? null)).toEqual([null, "passed"]);
  });

  it("rejects a fix that deletes a pinned file; a changed reproduction goes back through reproduce and approval", async () => {
    let ws = "";
    const deletes: ScriptStep = async function* () {
      rmSync(path.join(ws, "tests", "repro.sh"));
      yield text("Removed the failing test.");
      yield stop;
    };
    const h = await start({ script: [write("w1", "src/value.txt", "42\n"), deletes] });
    ws = h.ws;
    await h.reproduced();
    await h.ok(h.client.call("approveSpecPhase", { params: { id: "demo", phase: "bugfix" }, query: {}, body: {} }));
    const from = h.events.length;
    await h.ok(h.client.call("fixBugfix", { params: { id: "demo" }, query: {}, body: { maxAttempts: 1 } }));
    const finished = await h.finished(from);
    expect(finished).toMatchObject({ stage: "fix", outcome: "failed", attempts: 1, attentionId: expect.any(String) });
    expect((await h.state()).receipts.at(-1)).toMatchObject({ outcome: "failed", after: null, reason: expect.stringContaining("The reproduction's files changed: tests/repro.sh (deleted); restore them — fix the code, not the test.") });
    const cards = await h.ok(h.client.call("listAttention", { query: {} }));
    expect(cards.attention).toMatchObject([{ id: finished?.attentionId, kind: "bugfix", detail: { stage: "fix", outcome: "failed", failedChecks: ["reproduction"] } }]);
    expect(await h.phase()).toBe("executing");
    // The next fix can't start against a reproduction that's gone.
    expect(await h.client.call("fixBugfix", { params: { id: "demo" }, query: {}, body: {} })).toMatchObject({ ok: false, error: { status: 409, message: expect.stringContaining("tests/repro.sh (deleted). Restore them, or reproduce the bug again") } });

    // The user changes the reproduction (and puts the unfixed code back): reproducing again reopens bugfix.md for approval, with the new pins.
    const changed = `${REPRO}# v2\n`;
    writeFileSync(path.join(ws, "tests", "repro.sh"), changed);
    writeFileSync(path.join(ws, "src", "value.txt"), "41\n");
    const again = h.events.length;
    expect(await h.ok(h.client.call("reproduceBugfix", { params: { id: "demo" }, query: {}, body: {} }))).toMatchObject({ phase: "bugfix", running: { stage: "reproduce" } });
    expect(await h.finished(again)).toMatchObject({ stage: "reproduce", outcome: "passed" });
    expect(h.specJson()).toMatchObject({ phase: "bugfix", approvals: { bugfix: null }, bugfix: { reproduction: { files: [{ path: "tests/repro.sh", sha256: sha256(changed) }] } } });
    expect((await h.ok(h.client.call("approveSpecPhase", { params: { id: "demo", phase: "bugfix" }, query: {}, body: {} }))).spec.phase).toBe("executing");
  });

  it("raises a card when maxAttempts run out, and the spec stays executing", async () => {
    const h = await start({ script: [done("Looked, changed nothing."), done("Still nothing.")] });
    await h.reproduced();
    await h.ok(h.client.call("approveSpecPhase", { params: { id: "demo", phase: "bugfix" }, query: {}, body: {} }));
    const from = h.events.length;
    await h.ok(h.client.call("fixBugfix", { params: { id: "demo" }, query: {}, body: { maxAttempts: 2 } }));
    const finished = await h.finished(from);
    expect(finished).toMatchObject({ stage: "fix", outcome: "failed", attempts: 2, attentionId: expect.any(String) });
    expect(lastUserText(h.model.requests[1])).toContain("The reproduction `sh tests/repro.sh` failed (exit code 1); it has to pass now.");
    const cards = await h.ok(h.client.call("listAttention", { query: {} }));
    expect(cards.attention).toMatchObject([{ id: finished?.attentionId, kind: "bugfix", detail: { stage: "fix", outcome: "failed", attempts: 2, maxAttempts: 2, failedChecks: ["reproduction"] } }]);
    expect(await h.phase()).toBe("executing");
    expect((await h.state()).receipts.at(-1)).toMatchObject({ stage: "fix", outcome: "failed", before: { status: "failed" }, after: { status: "failed" }, attentionId: finished?.attentionId });
  });

  it("blocks the fix on an unconfirmed project.json: nothing runs", async () => {
    const h = await start({ project: "unconfirmed", script: [] });
    // The reproduction is bugfix.md's own command: it runs without project.json.
    expect(await h.reproduced()).toMatchObject({ outcome: "passed" });
    await h.ok(h.client.call("approveSpecPhase", { params: { id: "demo", phase: "bugfix" }, query: {}, body: {} }));
    const from = h.events.length;
    expect(await h.client.call("fixBugfix", { params: { id: "demo" }, query: {}, body: {} })).toMatchObject({ ok: false, error: { status: 409, message: expect.stringContaining("project.json") } });
    expect(h.events.slice(from)).toEqual([]);
    expect(h.model.requests).toHaveLength(0);
    expect(await h.phase()).toBe("executing");
  });

  it("answers 400, 404, 409, and 503, and refuses requests without the token, from a foreign Origin, or with a foreign Host", async () => {
    const h = await start();
    const status = async (result: Promise<{ ok: boolean; error?: { status: number } }>) => {
      const settled = await result;
      return settled.ok ? 200 : (settled.error?.status ?? 0);
    };
    expect(await status(h.client.call("getBugfix", { params: { id: "nope" }, query: {} }))).toBe(404);
    expect(await status(h.client.call("reproduceBugfix", { params: { id: "nope" }, query: {}, body: {} }))).toBe(404);
    const headers = { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" };
    await h.ok(h.client.call("createSpec", { body: { name: "demo", workflow: "bugfix" } }));
    await h.ok(h.client.call("createSpec", { body: { name: "feature", workflow: "requirements-first" } }));
    expect((await fetch(`${h.url}/mermaide/v1/specs/demo/bugfix/reproduce`, { method: "POST", headers, body: JSON.stringify({ maxAttempts: 0 }) })).status).toBe(400);
    expect((await fetch(`${h.url}/mermaide/v1/specs/demo/bugfix/fix`, { method: "POST", headers, body: JSON.stringify({ parallel: true }) })).status).toBe(400);
    expect(await h.client.call("getBugfix", { params: { id: "feature" }, query: {} })).toMatchObject({ ok: false, error: { status: 409, message: expect.stringContaining("not a Bug Fix spec") } });
    expect(await h.client.call("fixBugfix", { params: { id: "demo" }, query: {}, body: {} })).toMatchObject({ ok: false, error: { status: 409 } });
    expect(await h.client.call("stopBugfix", { params: { id: "demo" }, query: {} })).toMatchObject({ ok: true, value: { stopped: false, state: { running: null } } });
    const without = await start({ withBugfix: false });
    expect(await status(without.client.call("getBugfix", { params: { id: "demo" }, query: {} }))).toBe(503);

    const host = new URL(h.url).host;
    const send = (method: "GET" | "POST", route: string, extra: Readonly<Record<string, string>>) =>
      new Promise<number>((resolve, reject) => {
        const request = httpRequest(`${h.url}${route}`, { method, headers: { ...(method === "POST" ? { "content-type": "application/json" } : {}), ...extra } }, (response) => {
          response.resume();
          resolve(response.statusCode ?? 0);
        });
        request.on("error", reject);
        request.end(method === "POST" ? "{}" : undefined);
      });
    const routes: readonly (readonly ["GET" | "POST", string])[] = [
      ["POST", "/mermaide/v1/specs/demo/bugfix/reproduce"],
      ["POST", "/mermaide/v1/specs/demo/bugfix/fix"],
      ["POST", "/mermaide/v1/specs/demo/bugfix/stop"],
      ["GET", "/mermaide/v1/specs/demo/bugfix"],
    ];
    for (const [method, route] of routes) {
      expect(await send(method, route, { host }), route).toBe(401);
      expect(await send(method, route, { host, authorization: `Bearer ${TOKEN}`, origin: "https://evil.example" }), route).toBe(403);
      expect(await send(method, route, { host: "evil.example", authorization: `Bearer ${TOKEN}` }), route).toBe(403);
    }
    expect(h.events).toEqual([]);
    expect(h.model.requests).toHaveLength(0);
    expect(readFileSync(path.join(h.ws, SPEC, "spec.json"), "utf8")).not.toContain("bugfix\": {");
  });
});
