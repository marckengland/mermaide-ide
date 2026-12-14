// Task 5.5: the spec task runner on a real engine (scripted model, the test write tool, the
// permission policy), real hooks and verifier commands under the OS sandbox, and a fixture spec:
// a first-attempt pass, a failure fed back to the same session, maxAttempts and the task card
// (and "Run the task again" from it), a PreTaskExec block, the receipt in spec.json, the
// checkboxes and their parents, "Run all" in the graph's order with stop, resume, and cancel,
// and the model pinned for the whole task. POSIX shell lines, so skipped on Windows (backlog:
// the verifier under PowerShell).
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { Engine, estimateTokens, policyToolPolicy, type ModelEvent, type ModelRequest } from "@mermaide/engine";
import { CommandRunner, HookEngine, HookService } from "@mermaide/hooks";
import { environmentLookup, floorContext, initShellParser, PolicyEngine, Redactor, SecretReferences } from "@mermaide/policy";
import { ProjectService } from "@mermaide/project";
import { TaskCheck as TaskCheckSchema, TaskEvent as TaskEventSchema, TaskReceipt, type Attention, type SessionId, type TaskEvent } from "@mermaide/protocol";
import { profileFromFloors, Sandbox } from "@mermaide/sandbox";
import { createSessionStore, createTurnStore, migrate, openDatabase } from "@mermaide/storage";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { call, ScriptedModel, stop, text, toolCalls, untilAborted, type ScriptStep } from "../../engine/test/support/scripted.ts";
import { writeFileTool } from "../../engine/test/support/write-tool.ts";
import { command, hookItem } from "../../hooks/test/support.ts";
import { cardApprover, readSpecState, SpecEngine, TaskRunner, Verifier, type TaskRunnerOptions, type VerifierOptions, type VerifierRunOutcome } from "../src/index.ts";

// On Linux the sandbox gives every process a private /tmp, so the workspaces live under home there.
const base = realpathSync.native(mkdtempSync(join(process.platform === "linux" ? homedir() : tmpdir(), "mermaide-runner-")));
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

it("binds board execution identity to active runs and durable receipts without replay", async () => {
  const h = await start({ script: [async function* (_request: ModelRequest, signal: AbortSignal) { await untilAborted(signal); }] });
  const operationKey = "a3ce8150-e6ed-4df2-80cc-42b03b02afc7";
  const target = { id: "demo", task: "1.1" };
  const first = h.tasks.startTask(target, { operationKey });
  expect(first.ok).toBe(true);
  if (!first.ok) return;
  const repeated = h.tasks.startTask(target, { operationKey });
  expect(repeated).toMatchObject({ ok: true, value: { state: { operationKey } } });
  expect(h.tasks.stop({ id: "demo" }, "3c984a4a-f953-4517-ab57-aab3258742a8")).toMatchObject({ ok: false, error: { kind: "conflict" } });
  expect(h.tasks.state({ id: "demo" })).toMatchObject({ ok: true, value: { operationKey } });
  expect(h.tasks.stop({ id: "demo" }, operationKey).ok).toBe(true);
  await first.value.done;
  expect(h.runs("1.1")).toHaveLength(1);
  expect(h.runs("1.1")[0]).toMatchObject({ operationKey, outcome: "stopped" });
  const calls = h.model.requests.length;
  const replay = h.tasks.startTask(target, { operationKey });
  expect(replay.ok).toBe(true);
  if (replay.ok) await replay.value.done;
  expect(h.runs("1.1")).toHaveLength(1);
  expect(h.model.requests).toHaveLength(calls);
});

it("rejects a queued source identity mismatch before any model request", async () => {
  const h = await start({ script: [done()] });
  const result = await h.tasks.runTask({ id: "demo", task: "1.1" }, { operationKey: "87d3990c-3527-4d4e-af15-4c69ee564617", inputHash: "f".repeat(64) });
  expect(result).toMatchObject({ ok: false, error: { kind: "conflict" } });
  expect(h.model.requests).toHaveLength(0);
  expect(h.box("1.1")).toBe(" ");
});

it("preserves exact imported task approval before writing managed progress markers", async () => {
  const h = await start({ script: [done()] });
  const file = join(h.ws, SPEC, "spec.json"), state = JSON.parse(readFileSync(file, "utf8"));
  state.approvals.tasks = { sha256: createHash("sha256").update(TASKS).digest("hex"), at: new Date().toISOString() };
  writeFileSync(file, JSON.stringify(state));
  const result = await h.tasks.runTask({ id: "demo", task: "1.1" });
  expect(result).toMatchObject({ ok: true, value: { outcome: "done" } });
  expect(h.box("1.1")).toBe("x"); expect(h.model.requests).toHaveLength(1);
});
const REQUIREMENTS = `# Requirements: Demo
### Requirement 1: The value
**User Story:** As a user, I want the value, so that I can read it.
#### Acceptance Criteria
1. THE Demo SHALL keep 42 in src/value.txt.
### Requirement 2: Notes
**User Story:** As a user, I want notes.
#### Acceptance Criteria
1. THE Demo SHALL keep ok in docs/notes.md.
`;
const DESIGN = "# Design: Demo\n\n## Overview\nTwo files.\n\n## The value file (R1.1)\nOne line with the number.\n\n## Notes (R2)\nOne line.\n";
const TASKS = `# Implementation Plan

- [ ] 1. Value
  - [ ] 1.1 Write the value to \`src/value.txt\`, next to \`src/seed.txt\`
    - _Requirements: 1.1_
    - _Role: backend_
  - [ ]* 1.2 Property test for the value
    - _Requirements: 1.1_
- [ ] 2. Notes
  - [ ] 2.1 Write \`docs/notes.md\`
    - _Requirements: 2.1_

## Task Dependency Graph

\`\`\`json
{
  "waves": [
    { "id": 0, "tasks": ["2.1"] }
    { "id": 1, "tasks": ["1.1"] }
  ]
}
\`\`\`
`;
// The project's tests: a file that exists has to hold its value.
const TEST_SH = [
  'if [ -f src/value.txt ] && ! grep -q 42 src/value.txt; then echo "value.test: expected 42 in src/value.txt, got $(cat src/value.txt)" >&2; exit 1; fi',
  'if [ -f docs/notes.md ] && ! grep -q ok docs/notes.md; then echo "notes.test: expected ok in docs/notes.md" >&2; exit 1; fi',
  'echo "tests ok"',
].join("\n");
const PERMISSIONS = ["version: 1", "rules:", "  - { kind: shell, pattern: 'sh scripts/*', decision: allow }", "  - { kind: write, pattern: 'src/**', decision: allow }", "  - { kind: write, pattern: 'docs/**', decision: allow }"].join("\n");
const CHAINS: Readonly<Record<string, readonly string[]>> = { backend: ["acme/backend-1", "acme/backend-2"], default: ["acme/default-1"] };

const writeEvents = (id: string, file: string, content: string): ModelEvent[] => [call(id, "write", { path: file, content }), toolCalls];
const write = (id: string, file: string, content: string): ScriptStep => writeEvents(id, file, content);
const done = (message = "Done."): ScriptStep => [text(message), stop];
/** The last user message's text in a model request. */
const lastUserText = (request: ModelRequest | undefined): string =>
  [...(request?.messages ?? [])]
    .reverse()
    .find((message) => message.role === "user")
    ?.content.map((part) => (part.type === "text" ? part.text : ""))
    .join("") ?? "";

let count = 0;
async function start(options: {
  readonly script: readonly ScriptStep[];
  readonly hooks?: readonly Record<string, unknown>[];
  readonly runner?: Partial<TaskRunnerOptions>;
  readonly project?: Readonly<Record<string, unknown>>;
  readonly approve?: (turns: Engine["turns"]) => VerifierOptions["approve"];
  readonly verificationRun?: VerifierOptions["run"];
}) {
  const root = join(base, `r${(count += 1)}`);
  const ws = join(root, "ws");
  const temp = join(root, "tmp");
  for (const dir of [join(ws, "scripts"), join(ws, "src"), join(ws, SPEC), temp]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(ws, "scripts", "build.sh"), 'echo "build ok"\n');
  writeFileSync(join(ws, "scripts", "test.sh"), `${TEST_SH}\n`);
  for (const script of ["build.sh", "test.sh"]) chmodSync(join(ws, "scripts", script), 0o755);
  writeFileSync(join(ws, "src", "seed.txt"), "seed 7\n");
  writeFileSync(join(ws, ".mermaide", "permissions.yaml"), `${PERMISSIONS}\n`);
  writeFileSync(join(ws, SPEC, "requirements.md"), REQUIREMENTS);
  writeFileSync(join(ws, SPEC, "design.md"), DESIGN);
  writeFileSync(join(ws, SPEC, "tasks.md"), TASKS);
  writeFileSync(join(ws, SPEC, "spec.json"), `${JSON.stringify({ version: 1, workflow: "requirements-first", phase: "executing", approvals: { requirements: null, design: null, tasks: null } }, null, 2)}\n`);
  const project = new ProjectService({ workspace: ws });
  project.save({ text: `${JSON.stringify({ version: 1, build: "sh scripts/build.sh", test: "sh scripts/test.sh", ...options.project }, null, 2)}\n`, baseSha256: null });

  const git = { defaultBranches: () => ["main"], currentBranch: () => "feature" };
  const policy = await PolicyEngine.create({ workspace: ws, userConfigDir: join(root, "user"), home: join(root, "home"), git, tempDirs: [temp] });
  const floors = floorContext({ workspace: ws, tempDirs: [temp], git });
  const redactor = new Redactor();
  const runner = new CommandRunner({ sandbox, profile: () => profileFromFloors(floors, { toolCaches: false }), secrets: new SecretReferences({ lookups: [environmentLookup({})], known: redactor }), env: { PATH: process.env.PATH, HOME: process.env.HOME } });
  const db = openDatabase(":memory:");
  migrate(db);
  const model = new ScriptedModel(options.script);
  const engine = new Engine({ sessions: createSessionStore(db), turns: createTurnStore(db), model, tools: [writeFileTool(ws)], policy: policyToolPolicy(policy), delay: async () => undefined });
  const specs = new SpecEngine({ workspace: ws, host: engine });
  const items = [hookItem("task", options.hooks ?? [], { file: join(ws, ".mermaide", "hooks", "task.json") })];
  const hooks = new HookService({ engine: new HookEngine({ items: () => items, workspace: ws, run: (input) => runner.run(input), redact: (value) => redactor.redact(value).text }), workspace: ws, attention: engine.turns });
  const approve = options.approve?.(engine.turns);
  const verifier = new Verifier({ workspace: ws, project, policy, run: options.verificationRun ?? ((input) => runner.run(input)), redact: (value) => redactor.redact(value).text, ...(approve ? { approve } : {}) });
  const events: TaskEvent[] = [];
  const tasks = new TaskRunner({
    workspace: ws,
    host: engine,
    specs,
    verifier,
    hooks,
    roleChain: (role) => CHAINS[role] ?? [],
    readAccess: (absolute) => {
      const verdict = policy.evaluate({ kind: "read", target: absolute });
      return verdict.decision === "allow" ? { allowed: true } : { allowed: false, reason: verdict.reason };
    },
    estimate: estimateTokens,
    onEvent: (event) => events.push(event),
    ...options.runner,
  });
  cleanups.push(async () => {
    tasks.close();
    await tasks.idle();
    specs.close();
    await engine.close();
    db.close();
  });
  const read = (file: string) => readFileSync(join(ws, file), "utf8");
  const box = (id: string) => new RegExp(`- \\[(.)\\]\\*? ${id.replace(".", "\\.")}[ .]`).exec(read(`${SPEC}/tasks.md`))?.[1];
  const runs = (task: string) => {
    const state = readSpecState(join(ws, SPEC, "spec.json"));
    return state.ok ? (state.state.runs?.[task] ?? []) : [];
  };
  const cards = (): Attention[] => {
    const listed = engine.turns.listAttention({ status: "all" });
    return listed.ok ? listed.value : [];
  };
  return { ws, engine, model, tasks, specs, read, box, runs, cards, events };
}

const pilotOutput = "Error: Test timed out in 30000ms.\nError: listen EPERM: operation not permitted 127.0.0.1\n"
  + "Additional test output\n".repeat(480);
const pilotFailure = { kind: "exited", code: 1, stdout: "", stderr: pilotOutput, sandboxed: true } as const;

it.each([
  ["denied sandboxed listener", pilotFailure, "failed", 1, true],
  ["ordinary sandboxed timeout", { kind: "timeout", stdout: "", stderr: "Waiting for a response", sandboxed: true }, "timeout", 124, false],
  ["failure outside the sandbox", { ...pilotFailure, sandboxed: false }, "failed", 1, false],
] satisfies readonly [string, VerifierRunOutcome, string, number, boolean][])("saves the verification diagnostic for %s", async (_label, outcome, status, exitCode, denied) => {
  const h = await start({ script: [done()], project: { build: undefined }, runner: { maxAttempts: 1 }, verificationRun: async () => outcome });
  const result = await h.tasks.runTask({ id: "demo", task: "1.1" });
  expect(result).toMatchObject({ ok: true, value: { outcome: "stopped_on_failure" } });
  const [saved] = h.runs("1.1");
  expect(saved).toMatchObject({ outcome: "failed", verification: "failed" });
  const check = saved?.attemptResults?.[0]?.checks.find(check => check.name === "test");
  expect(check).toMatchObject({ status, exitCode, sandboxed: outcome.sandboxed });
  const storedCheck = JSON.parse(h.read(SPEC + "/spec.json")).runs["1.1"][0].attemptResults[0].checks.find((check: { name: string }) => check.name === "test");
  expect(TaskCheckSchema.omit({ diagnostic: true }).strict().parse(storedCheck)).toMatchObject({ status, exitCode });
  expect(h.tasks.receipts({ id: "demo" }, "1.1")).toMatchObject({ ok: true, value: [{ attemptResults: [{ checks: expect.arrayContaining([check]) }] }] });
  const diagnostic = "The sandboxed test check reported a denied loopback listener.";
  if (denied) {
    expect(check).toHaveProperty("diagnostic", "loopback_listener_denied");
    expect(storedCheck.output).toContain("[Mermaide verification: denied loopback listener]");
    expect(saved?.reason?.split("\n")[1]).toBe(diagnostic);
    expect(check?.output).not.toContain("listen EPERM");
  } else {
    expect(check).not.toHaveProperty("diagnostic");
    expect(saved?.reason).not.toContain("denied loopback listener");
    if (status === "timeout") expect(saved?.reason).toContain("test: timed out");
  }
  expect(h.box("1.1")).toBe(" ");
});

it("retries an explicitly answered Board task card while keeping API replays idempotent", async () => {
  const h = await start({ script: [async function* () { throw new Error("temporary model failure"); }, done()], runner: { maxAttempts: 1 } });
  const target = { id: "demo", task: "1.1" };
  const request = { operationKey: "a3ce8150-e6ed-4df2-80cc-42b03b02afc7" };
  const first = await h.tasks.runTask(target, request);
  expect(first).toMatchObject({ ok: true, value: { outcome: "stopped_on_failure" } });
  expect(await h.tasks.runTask(target, request)).toEqual(first);
  expect(h.model.requests).toHaveLength(1);
  const [card] = h.cards();
  expect(card).toMatchObject({ kind: "task", status: "pending" });
  expect(await h.engine.turns.answerAttention(card!.id, { optionId: "retry" })).toMatchObject({ ok: true });
  await h.tasks.idle();
  expect(h.box("1.1")).toBe("x");
  const receipts = h.runs("1.1");
  expect(receipts).toHaveLength(2);
  expect(receipts[1]).toMatchObject({ outcome: "passed", operationKey: request.operationKey, sessionId: receipts[0]?.sessionId });
  expect(await h.tasks.runTask(target, request)).toMatchObject({ ok: true, value: { outcome: "done" } });
  expect(h.model.requests).toHaveLength(2);
});

describe.skipIf(process.platform === "win32")("the task runner", () => {
  it("binds routing before execution and reports distinct verifier outcomes and actual attempt models", async () => {
    const bound: unknown[] = [], verified: boolean[] = [];
    const h = await start({ script: [write("bad", "src/value.txt", "wrong\\n"), done(), write("good", "src/value.txt", "42\\n"), done()], runner: { routing: {
      bind: (input) => bound.push(input),
      verified: (input) => verified.push(input.passed),
      model: () => "acme/backend-1",
    } } });
    const result = await h.tasks.runTask({ id: "demo", task: "1.1" });
    expect(result.ok && result.value.outcome).toBe("done");
    expect(bound).toHaveLength(1);
    expect(bound[0]).toMatchObject({ model: "acme/backend-1", role: "backend", source: "role", id: expect.any(String) });
    expect(verified).toEqual([false, true]);
    expect(h.runs("1.1")[0]?.attemptResults?.map((attempt) => attempt.model)).toEqual(["acme/backend-1", "acme/backend-1"]);
  });

  it("keeps a task unchecked when a confirmed project has no verification commands", async () => {
    const h = await start({ script: [done()], project: { build: undefined, test: undefined } });
    expect(await h.tasks.runTask({ id: "demo", task: "1.1" })).toMatchObject({ ok: true, value: { outcome: "stopped_on_failure" } });
    expect(h.box("1.1")).toBe(" ");
    expect(h.runs("1.1")[0]).toMatchObject({ outcome: "blocked", verification: "skipped" });
  });

  it.each(["before", "during", "between"] as const)("refreshes approved input hashes %s task execution", async (when) => {
    let ws = "";
    const change = () => writeFileSync(join(ws, SPEC, "requirements.md"), REQUIREMENTS + "\\nChanged after approval.\\n");
    const h = await start({
      script: [async function* () { if (when === "during") change(); yield text("Done"); yield stop; }, done()],
      runner: when === "between" ? { hooks: {
        taskStarting: async () => ({ decision: "run" }),
        taskFinished: async () => { change(); return { fired: [], suppressed: [] }; },
      } } : {},
    });
    ws = h.ws;
    writeFileSync(join(ws, SPEC, "spec.json"), JSON.stringify({
      version: 1, workflow: "requirements-first", phase: "executing",
      approvals: { requirements: { sha256: createHash("sha256").update(REQUIREMENTS).digest("hex"), at: new Date().toISOString() }, design: null, tasks: null },
    }));
    if (when === "before") change();
    await h.tasks.runAll({ id: "demo" });
    expect(h.model.requests).toHaveLength(when === "before" ? 0 : 1);
    expect(h.box("1.1")).toBe(" ");
    if (when === "during") expect(h.box("2.1")).toBe(" ");
    expect(h.specs.status({ id: "demo" })).toMatchObject({ ok: true, value: { phase: "stale" } });
  });

  it("refuses old-context completion when changed inputs were reapproved during the turn", async () => {
    let ws = "";
    const h = await start({ script: [async function* () {
      const content = REQUIREMENTS + "\\nNew approved obligation.\\n";
      writeFileSync(join(ws, SPEC, "requirements.md"), content);
      writeFileSync(join(ws, SPEC, "spec.json"), JSON.stringify({
        version: 1, workflow: "requirements-first", phase: "executing",
        approvals: { requirements: { sha256: createHash("sha256").update(content).digest("hex"), at: new Date().toISOString() }, design: null, tasks: null },
      }));
      yield text("Done"); yield stop;
    }] });
    ws = h.ws;
    writeFileSync(join(ws, SPEC, "spec.json"), JSON.stringify({
      version: 1, workflow: "requirements-first", phase: "executing",
      approvals: { requirements: { sha256: createHash("sha256").update(REQUIREMENTS).digest("hex"), at: new Date().toISOString() }, design: null, tasks: null },
    }));
    const result = await h.tasks.runTask({ id: "demo", task: "1.1" });
    expect(result).toMatchObject({ ok: true, value: { outcome: "stopped_on_failure" } });
    expect(h.box("1.1")).toBe(" ");
    expect(h.runs("1.1")[0]).toMatchObject({ outcome: "blocked", reason: expect.stringContaining("approved inputs changed") });
  });

  it("refreshes approved context when retrying from a task card in the same session", async () => {
    const h = await start({ script: [async function* () { throw new Error("temporary model failure"); }, done()], runner: { maxAttempts: 1 } });
    await h.tasks.runTask({ id: "demo", task: "1.1" });
    const [card] = h.cards();
    expect(card?.kind).toBe("task");
    const updated = REQUIREMENTS.replace("keep 42", "keep UNIQUE_UPDATED_ACCEPTANCE and 42");
    writeFileSync(join(h.ws, SPEC, "requirements.md"), updated);
    const state = JSON.parse(h.read(SPEC + "/spec.json"));
    state.approvals.requirements = { sha256: createHash("sha256").update(updated).digest("hex"), at: new Date().toISOString() };
    writeFileSync(join(h.ws, SPEC, "spec.json"), JSON.stringify(state));
    expect(await h.engine.turns.answerAttention(card!.id, { optionId: "retry" })).toMatchObject({ ok: true });
    await h.tasks.idle();
    expect(h.box("1.1")).toBe("x");
    expect(h.model.requests).toHaveLength(2);
    expect(h.model.requests[1]?.sessionId).toBe(h.model.requests[0]?.sessionId);
    expect(JSON.stringify(h.model.requests[1])).toContain("UNIQUE_UPDATED_ACCEPTANCE");
  });

  it("passes on the first attempt: context, pinned model, hooks, receipt, then the checkbox and its parent", async () => {
    const seen: string[] = [];
    const h = await start({
      hooks: [command("post", "PostTaskExec", "cat > post.json")],
      script: [
        (request, signal) => {
          // While the task runs, it and its parent are in progress.
          seen.push(`${h.box("1.1")}${h.box("1")}`);
          return (async function* () {
            for (const event of writeEvents("w1", "src/value.txt", "42\n")) if (!signal.aborted) yield event;
          })();
        },
        done("Wrote the value."),
      ],
    });
    const result = await h.tasks.runTask({ id: "demo", task: "1.1" });
    expect(result).toMatchObject({ ok: true, value: { outcome: "done", failedTask: null } });
    if (!result.ok) return;
    const [report] = result.value.runs;
    expect(report?.receiptError).toBeNull();
    expect(seen).toEqual(["--"]);
    // The run's events, each a valid TaskEvent, the end once the run is idle.
    const sessionId = report?.receipt.sessionId;
    expect(h.events.map((event) => TaskEventSchema.parse(event))).toEqual([
      { id: "demo", root: ".mermaide/specs", reason: "started", mode: "task", task: "1.1", sessionId, model: "acme/backend-1" },
      { id: "demo", root: ".mermaide/specs", reason: "attempt", task: "1.1", sessionId, turnId: report?.receipt.attemptResults[0]?.turnId, attempt: 1, maxAttempts: 3 },
      { id: "demo", root: ".mermaide/specs", reason: "verified", task: "1.1", sessionId, attempt: 1, verification: "passed", failedChecks: [] },
      { id: "demo", root: ".mermaide/specs", reason: "finished", task: "1.1", sessionId, outcome: "passed", attempts: 1, attentionId: null, receiptSaved: true },
      { id: "demo", root: ".mermaide/specs", reason: "ended", outcome: "done", failedTask: null },
    ]);
    expect(h.box("1.1")).toBe("x");
    // The optional 1.2 doesn't hold the parent back.
    expect(h.box("1")).toBe("x");
    expect(h.box("2")).toBe(" ");

    // The first message: the task, its criterion, the design section, the named file attached.
    const first = h.model.requests[0];
    const prompt = lastUserText(first);
    expect(prompt).toContain("Task 1.1 of the spec in `.mermaide/specs/demo/`");
    expect(prompt).toContain("- [-] 1.1 Write the value to `src/value.txt`");
    // Within the budget, requirements.md and design.md come whole.
    expect(prompt).toContain("## requirements.md (the task references 1.1)\n# Requirements: Demo");
    expect(prompt).toContain("## design.md\n# Design: Demo");
    const reference = first?.messages.flatMap((message) => message.content).find((part) => part.type === "reference");
    expect(reference).toMatchObject({ kind: "file", source: "src/seed.txt", text: "seed 7\n" });
    // Pinned: the task's role chain's first model, on every call.
    expect(h.model.requests.map((request) => request.model)).toEqual(["acme/backend-1", "acme/backend-1"]);

    // The receipt, in spec.json.
    const [run] = h.runs("1.1");
    expect(run).toMatchObject({ executor: "mermaide", outcome: "passed", model: "acme/backend-1", role: "backend", modelSource: "role", attempts: 1, maxAttempts: 3, verification: "passed", changedFiles: ["src/value.txt"], reason: null, attentionId: null, hooks: { pre: { decision: "run" }, post: { fired: ["hook:task/post"], suppressed: [] } } });
    expect(run?.attemptResults?.[0]).toMatchObject({ attempt: 1, turn: "completed", verification: "passed" });
    expect(run?.attemptResults?.[0]?.checks.map((check) => [check.name, check.status, check.output])).toEqual([
      ["build", "passed", ""],
      ["test", "passed", ""],
      ["typecheck", "skipped", "Not configured in .mermaide/project.json."],
      ["lint", "skipped", "Not configured in .mermaide/project.json."],
    ]);
    expect(Date.parse(run?.at ?? "") >= Date.parse(run?.startedAt ?? "")).toBe(true);
    expect(JSON.parse(h.read("post.json"))).toMatchObject({ hook_event_name: "PostTaskExec", task: { spec: "demo", id: "1.1", outcome: "done", requirements: ["1.1"] } });
    const receipts = h.tasks.receipts({ id: "demo" }, "1.1");
    expect(receipts.ok && receipts.value.map((receipt) => TaskReceipt.parse(receipt).sessionId)).toEqual([report?.receipt.sessionId]);
  });

  it("feeds a failed verification back to the same session, and keeps the model pinned when the session's changes", async () => {
    let sessionId: SessionId | undefined;
    const h = await start({
      script: [
        (request) => {
          sessionId = request.sessionId;
          // Changing the session's model mid-task doesn't move the task off its model.
          h.engine.updateSession(request.sessionId, { model: "acme/other" });
          return (async function* () {
            yield* writeEvents("w1", "src/value.txt", "41\n");
          })();
        },
        done("Wrote it."),
        write("w2", "src/value.txt", "42\n"),
        done("Fixed it."),
      ],
      runner: { maxAttempts: 3 },
    });
    const result = await h.tasks.runTask({ id: "demo", task: "1.1" }, { model: "acme/picked" });
    expect(result).toMatchObject({ ok: true, value: { outcome: "done" } });
    expect(h.box("1.1")).toBe("x");
    expect(new Set(h.model.requests.map((request) => request.sessionId))).toEqual(new Set([sessionId]));
    expect(h.model.requests.map((request) => request.model)).toEqual(["acme/picked", "acme/picked", "acme/picked", "acme/picked"]);
    const feedback = lastUserText(h.model.requests[2]);
    expect(feedback).toContain("Attempt 1 of 3: the verifier ran after your turn.");
    expect(feedback).toContain("value.test: expected 42 in src/value.txt, got 41");
    const [run] = h.runs("1.1");
    expect(run).toMatchObject({ outcome: "passed", model: "acme/picked", modelSource: "request", attempts: 2, verification: "passed" });
    expect(run?.attemptResults?.map((attempt) => [attempt.attempt, attempt.verification, attempt.checks.find((check) => check.name === "test")?.status])).toEqual([
      [1, "failed", "failed"],
      [2, "passed", "passed"],
    ]);
    expect(run?.attemptResults?.[0]?.checks.find((check) => check.name === "test")?.output).toContain("expected 42");
  });

  it("fails after maxAttempts with a task card, and 'Run the task again' reruns it in the same session", async () => {
    const h = await start({
      hooks: [command("post", "PostTaskExec", "cat > post.json")],
      script: [write("w1", "src/value.txt", "41\n"), done(), write("w2", "src/value.txt", "40\n"), done(), write("w3", "src/value.txt", "42\n"), done("Now it's right.")],
    });
    const result = await h.tasks.runTask({ id: "demo", task: "1.1" }, { maxAttempts: 2 });
    expect(result).toMatchObject({ ok: true, value: { outcome: "stopped_on_failure", failedTask: "1.1" } });
    if (!result.ok) return;
    const receipt = result.value.runs[0]?.receipt;
    expect(receipt).toMatchObject({ outcome: "failed", attempts: 2, maxAttempts: 2, verification: "failed" });
    expect(receipt?.reason).toContain("value.test: expected 42 in src/value.txt, got 40");
    // Back to not started, and so is its parent.
    expect(h.box("1.1")).toBe(" ");
    expect(h.box("1")).toBe(" ");
    expect(JSON.parse(h.read("post.json"))).toMatchObject({ task: { id: "1.1", outcome: "failed" } });
    const [card] = h.cards();
    expect(card).toMatchObject({ kind: "task", status: "pending", sessionId: receipt?.sessionId, detail: { spec: "demo", root: ".mermaide/specs", task: "1.1", outcome: "failed", attempts: 2, maxAttempts: 2, failedChecks: ["test"] } });
    expect(card?.options.map((option) => option.id)).toEqual(["retry", "dismiss"]);
    expect(receipt?.attentionId).toBe(card?.id);
    expect(h.runs("1.1")[0]).toMatchObject({ outcome: "failed", attentionId: card?.id });

    if (!card) return;
    expect(await h.engine.turns.answerAttention(card.id, { optionId: "retry" })).toMatchObject({ ok: true, value: { status: "answered" } });
    await h.tasks.idle();
    expect(h.box("1.1")).toBe("x");
    const again = h.runs("1.1")[1];
    expect(again).toMatchObject({ outcome: "passed", sessionId: receipt?.sessionId, attempts: 1 });
    expect(lastUserText(h.model.requests[4])).toContain("Run task 1.1 again");
  });

  it("stops a task a PreTaskExec hook blocks, with the hook's reason, before any model call", async () => {
    const h = await start({ hooks: [command("gate", "PreTaskExec", "echo 'tests are red' >&2; exit 2")], script: [] });
    const result = await h.tasks.runTask({ id: "demo", task: "1.1" });
    expect(result).toMatchObject({ ok: true, value: { outcome: "stopped_on_failure", failedTask: "1.1" } });
    expect(h.model.requests).toHaveLength(0);
    expect(h.read(`${SPEC}/tasks.md`)).toBe(TASKS);
    expect(h.runs("1.1")[0]).toMatchObject({ outcome: "blocked", attempts: 0, reason: "A PreTaskExec hook blocked the task: tests are red", hooks: { pre: { decision: "block", reason: "tests are red", hooks: ["hook:task/gate"] }, post: null } });
    expect(h.cards()).toEqual([]);
  });

  it("runs all in the graph's order, stops at a failure, resumes past completed tasks, and finishes the spec", async () => {
    const h = await start({
      script: [write("n1", "docs/notes.md", "ok\n"), done(), write("v1", "src/value.txt", "41\n"), done(), write("v2", "src/value.txt", "42\n"), done()],
    });
    const first = await h.tasks.runAll({ id: "demo" }, { maxAttempts: 1 });
    expect(first).toMatchObject({ ok: true, value: { outcome: "stopped_on_failure", failedTask: "1.1", skipped: [] } });
    if (!first.ok) return;
    // The graph puts 2.1 first; the optional 1.2 never runs.
    expect(first.value.runs.map((run) => [run.receipt.task, run.receipt.outcome])).toEqual([
      ["2.1", "passed"],
      ["1.1", "failed"],
    ]);
    expect([h.box("2.1"), h.box("2"), h.box("1.1"), h.box("1.2")]).toEqual(["x", "x", " ", " "]);
    // The first message of 1.1 lists what's completed and what earlier tasks changed.
    const prompt = lastUserText(h.model.requests[2]);
    expect(prompt).toContain("## Completed tasks\n- 2 Notes\n- 2.1 Write `docs/notes.md`");
    expect(prompt).toContain("## Files earlier tasks changed\n- `docs/notes.md`");

    const second = await h.tasks.runAll({ id: "demo" });
    expect(second).toMatchObject({ ok: true, value: { outcome: "done", skipped: ["2.1"] } });
    if (!second.ok) return;
    expect(second.value.runs.map((run) => [run.receipt.task, run.receipt.outcome])).toEqual([["1.1", "passed"]]);
    expect([h.box("1.1"), h.box("1"), h.box("1.2")]).toEqual(["x", "x", " "]);
    expect(h.specs.status({ id: "demo" })).toMatchObject({ ok: true, value: { phase: "done" } });
  });

  it("cancels a run through its signal: the turn stops, the task goes back, and the rest doesn't run", async () => {
    let entered: () => void = () => undefined;
    const running = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const h = await start({
      script: [
        (_request, signal) =>
          (async function* () {
            entered();
            await untilAborted(signal);
          })(),
      ],
    });
    const run = h.tasks.runAll({ id: "demo" });
    await running;
    expect(h.tasks.state({ id: "demo" })).toMatchObject({ ok: true, value: { id: "demo", root: ".mermaide/specs", mode: "all", current: { task: "2.1", attempt: 1 }, queue: ["1.1"], graphProblem: expect.stringContaining("isn't valid JSON") } });
    expect(h.box("2.1")).toBe("-");
    // A second run of the same spec waits its turn.
    expect(await h.tasks.runTask({ id: "demo", task: "1.1" })).toMatchObject({ ok: false, error: { kind: "conflict" } });
    expect(h.tasks.stop({ id: "demo" })).toMatchObject({ ok: true, value: { stopped: true } });
    const result = await run;
    expect(result).toMatchObject({ ok: true, value: { outcome: "stopped", failedTask: "2.1" } });
    expect(h.tasks.state({ id: "demo" })).toMatchObject({ ok: true, value: { mode: null, current: null, queue: [] } });
    expect(h.tasks.stop({ id: "demo" })).toMatchObject({ ok: true, value: { stopped: false } });
    expect(h.events.map((event) => event.reason)).toEqual(["started", "attempt", "finished", "stopped"]);
    expect([h.box("2.1"), h.box("2"), h.box("1.1")]).toEqual([" ", " ", " "]);
    expect(h.runs("2.1")[0]).toMatchObject({ outcome: "stopped", attempts: 1, reason: "The run was stopped.", hooks: { post: null } });
    expect(h.runs("1.1")).toEqual([]);
    expect(h.cards()).toEqual([]);
  });

  it("refuses a spec whose tasks aren't approved yet, and an unknown task", async () => {
    const h = await start({ script: [] });
    expect(await h.tasks.runTask({ id: "demo", task: "9.9" })).toMatchObject({ ok: false, error: { kind: "not_found" } });
    writeFileSync(join(h.ws, SPEC, "spec.json"), `${JSON.stringify({ version: 1, workflow: "requirements-first", phase: "tasks", approvals: {} })}\n`);
    expect(await h.tasks.runAll({ id: "demo" })).toMatchObject({ ok: false, error: { kind: "conflict", message: expect.stringContaining("approve tasks.md") } });
  });
});

// A verifier command the policy asks about (it isn't `sh scripts/*`): a permission card outside
// any tool call, answered like the shell tool's.
describe.skipIf(process.platform === "win32")("the verifier's approval cards", () => {
  const ASKS = { test: "sh ./scripts/test.sh" };
  const pendingAsk = async (h: Awaited<ReturnType<typeof start>>): Promise<Extract<Attention, { kind: "permission" }>> => {
    for (let waited = 0; waited < 10_000; waited += 20) {
      const card = h.cards().find((candidate) => candidate.kind === "permission" && candidate.status === "pending");
      if (card?.kind === "permission") return card;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    throw new Error("no permission card was raised");
  };
  const checks = (h: Awaited<ReturnType<typeof start>>) => h.runs("1.1")[0]?.attemptResults?.[0]?.checks.map((check) => [check.name, check.status]);

  it("shows the exact command and why; Allow runs it and the task passes", async () => {
    const h = await start({ project: ASKS, approve: (turns) => cardApprover({ cards: turns }), script: [write("w1", "src/value.txt", "42\n"), done()] });
    const run = h.tasks.runTask({ id: "demo", task: "1.1" });
    const card = await pendingAsk(h);
    const sessionId = h.tasks.state({ id: "demo" });
    expect(card).toMatchObject({ turnId: null, status: "pending", detail: { toolCallId: null, toolName: "shell", args: { command: "sh ./scripts/test.sh", cwd: h.ws }, purpose: "Verifying task 1.1 of demo runs its test check: `sh ./scripts/test.sh`." } });
    expect(card.detail.approvalId).toMatch(/^apr_/);
    expect(card.detail.reason).toBeTruthy();
    expect(card.options.map((option) => option.id).slice(0, 2)).toEqual(["allow", "deny"]);
    expect(sessionId.ok && sessionId.value.current?.sessionId).toBe(card.sessionId);
    // Nothing ran yet: the build passed, the test waits.
    expect(await h.engine.turns.answerAttention(card.id, { optionId: "allow" })).toMatchObject({ ok: true, value: { status: "answered", answer: { optionId: "allow" } } });
    // Single use: a different answer afterwards is refused.
    expect(await h.engine.turns.answerAttention(card.id, { optionId: "deny" })).toMatchObject({ ok: false, error: { kind: "conflict" } });
    expect(await run).toMatchObject({ ok: true, value: { outcome: "done" } });
    expect(checks(h)).toEqual([
      ["build", "passed"],
      ["test", "passed"],
      ["typecheck", "skipped"],
      ["lint", "skipped"],
    ]);
    expect(h.box("1.1")).toBe("x");
  });

  it("Deny blocks the task with a task card that says why, and runs nothing", async () => {
    const h = await start({ project: ASKS, approve: (turns) => cardApprover({ cards: turns }), script: [write("w1", "src/value.txt", "42\n"), done()] });
    const run = h.tasks.runTask({ id: "demo", task: "1.1" });
    const card = await pendingAsk(h);
    await h.engine.turns.answerAttention(card.id, { optionId: "deny" });
    expect(await run).toMatchObject({ ok: true, value: { outcome: "stopped_on_failure", failedTask: "1.1" } });
    const [receipt] = h.runs("1.1");
    expect(receipt).toMatchObject({ outcome: "blocked", attempts: 1, verification: "failed" });
    expect(receipt?.reason).toContain("The test command wasn't allowed to run: Not run: the user denied it");
    expect(checks(h)).toEqual([
      ["build", "passed"],
      ["test", "denied"],
      ["typecheck", "skipped"],
      ["lint", "skipped"],
    ]);
    expect(h.box("1.1")).toBe(" ");
    const task = h.cards().find((candidate) => candidate.kind === "task");
    expect(task).toMatchObject({ status: "pending", detail: { task: "1.1", outcome: "blocked", failedChecks: ["test"] } });
    // Only one model turn: a refusal isn't fed back as a failure to fix.
    expect(h.model.requests).toHaveLength(2);
  });

  it("stopping the run while it waits withdraws the card and stops the task", async () => {
    const h = await start({ project: ASKS, approve: (turns) => cardApprover({ cards: turns }), script: [write("w1", "src/value.txt", "42\n"), done()] });
    const run = h.tasks.runTask({ id: "demo", task: "1.1" });
    const card = await pendingAsk(h);
    expect(h.tasks.stop({ id: "demo" })).toMatchObject({ ok: true, value: { stopped: true } });
    expect(await run).toMatchObject({ ok: true, value: { outcome: "stopped" } });
    expect(h.engine.turns.getAttention(card.id)).toMatchObject({ ok: true, value: { status: "cancelled" } });
    expect(h.runs("1.1")[0]).toMatchObject({ outcome: "stopped", reason: "The run was stopped." });
    expect(h.box("1.1")).toBe(" ");
    expect(h.cards().filter((candidate) => candidate.kind === "task")).toEqual([]);
  });

  it("no answer before the timeout, or the Core closing while it waits, blocks the task with the reason", async () => {
    const timedOut = await start({ project: ASKS, approve: (turns) => cardApprover({ cards: turns, timeoutMs: 1_000 }), script: [write("w1", "src/value.txt", "42\n"), done()] });
    expect(await timedOut.tasks.runTask({ id: "demo", task: "1.1" })).toMatchObject({ ok: true, value: { outcome: "stopped_on_failure" } });
    expect(timedOut.runs("1.1")[0]).toMatchObject({ outcome: "blocked", reason: expect.stringContaining("no one answered its approval within 1 second") });
    expect(timedOut.cards().find((candidate) => candidate.kind === "permission")).toMatchObject({ status: "cancelled" });

    const closing = new AbortController();
    const closed = await start({ project: ASKS, approve: (turns) => cardApprover({ cards: turns, closing: closing.signal }), script: [write("w1", "src/value.txt", "42\n"), done()] });
    const run = closed.tasks.runTask({ id: "demo", task: "1.1" });
    await pendingAsk(closed);
    // The Core's shutdown: `closing` first, then the runner.
    closing.abort();
    closed.tasks.close();
    await run;
    await closed.tasks.idle();
    expect(closed.runs("1.1")[0]).toMatchObject({ outcome: "blocked", reason: expect.stringContaining("Mermaide closed before anyone answered its approval") });
    expect(closed.cards().find((candidate) => candidate.kind === "task")).toMatchObject({ status: "pending", detail: { outcome: "blocked" } });
  });
});

it("runs independent review after project verification and blocks task certification on incomplete review", async () => {
  let reviewed = 0;
  const h = await start({ script: [done()], runner: {
    codeReview: async input => {
      reviewed++;
      expect(input.context).toContain("keep 42");
      expect(input.signal.aborted).toBe(false);
      return { name: "review", command: "independent review", scope: "full", status: "error", exitCode: null, durationMs: 0, output: "Independent review coverage is incomplete.", sandboxed: true };
    },
  } });
  const result = await h.tasks.runTask({ id: "demo", task: "1.1" }, { maxAttempts: 1 });
  expect(reviewed).toBe(1);
  expect(result).toMatchObject({ ok: true, value: { outcome: "stopped_on_failure" } });
  expect(h.runs("1.1")[0]?.outcome).toBe("blocked");
  expect(h.box("1.1")).toBe(" ");
  expect(h.runs("1.1")[0]?.attemptResults?.[0]?.checks).toEqual(expect.arrayContaining([expect.objectContaining({ name: "build", status: "passed" }),expect.objectContaining({ name: "review", status: "error" })]));
});

it("rechecks independent review after PostTaskExec and refuses a stale task checkbox", async () => {
  let checked = 0;
  const h = await start({ script: [done()], runner: {
    codeReview: async () => ({ name: "review", command: "independent review", scope: "full", status: "passed", exitCode: null, durationMs: 0, output: "Captured changes reviewed", sandboxed: false }),
    codeReviewCurrent: async () => { checked++; return false; },
  } });
  const result = await h.tasks.runTask({ id: "demo", task: "1.1" }, { maxAttempts: 1 });
  expect(checked).toBe(1);
  expect(result).toMatchObject({ ok: true, value: { outcome: "stopped_on_failure" } });
  expect(h.runs("1.1")[0]).toMatchObject({ outcome: "blocked", verification: "failed" });
  expect(h.box("1.1")).toBe(" ");
});

it("blocks reviewed completion and archives the blocked outcome when post-hooks change another source", async () => {
  let reads = 0;
  const saved: import('../src/evidence.ts').VerificationEvidence[] = [];
  const h = await start({ script: [done()], runner: {
    codeReview: async () => ({ name: "review", command: "independent review", scope: "full", status: "passed", exitCode: null, durationMs: 0, output: "Reviewed", sandboxed: false }),
    codeReviewCurrent: async () => true,
    sourceIdentity: { capture: async () => ({ revision: null, contentSha256: ++reads <= 2 ? "a".repeat(64) : "b".repeat(64), complete: true }) },
    evidenceStore: { put: evidence => { saved.push(evidence); } },
  } });
  const result = await h.tasks.runTask({ id: "demo", task: "1.1" }, { maxAttempts: 1 });
  expect(result).toMatchObject({ ok: true, value: { outcome: "stopped_on_failure" } });
  expect(h.runs("1.1")[0]).toMatchObject({ outcome: "blocked", verification: "failed" });
  expect(saved.at(-1)).toMatchObject({ outcome: "blocked", source: { complete: false } });
  expect(h.box("1.1")).toBe(" ");
});

it('blocks task completion when verified-task Git commit fails',async()=>{
 const calls:string[]=[];
 const h=await start({script:[done()],runner:{git:{prepare:async()=>{calls.push('prepare');return 'fixture';},commit:async input=>{calls.push('commit');expect(input.task.id).toBe('1.1');throw Error('fixture commit refused');}}}});
 const result=await h.tasks.runTask({id:'demo',task:'1.1'});
 expect(calls).toEqual(['prepare','commit']);expect(h.box('1.1')).toBe(' ');
 expect(result).toMatchObject({ok:true,value:{outcome:'stopped_on_failure'}});
 expect(h.runs('1.1')[0]).toMatchObject({outcome:'blocked',reason:expect.stringContaining('fixture commit refused')});
 expect(h.model.requests).toHaveLength(1);
});
it('refuses a configured Git workflow before the first primary-model call when preparation fails',async()=>{
 const h=await start({script:[done()],runner:{git:{prepare:async()=>{throw Error('fixture dirty checkout');},commit:async()=>null}}});
 await h.tasks.runTask({id:'demo',task:'1.1'});expect(h.model.requests).toHaveLength(0);expect(h.box('1.1')).toBe(' ');
 expect(h.runs('1.1')[0]).toMatchObject({outcome:'blocked',reason:expect.stringContaining('fixture dirty checkout')});
});
