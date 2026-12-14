import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { Session, Turn } from "@mermaide/protocol";
import { startCore, type Cleanup, type LiveCore } from "./support/live-core.ts";

const cleanups: Cleanup[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
const models = (api: string) => `version: 1\nproviders:\n  fake: { name: Fake, sdk: openai-compatible, api: '${api}', env: [FAKE_API_KEY] }\nmodels:\n  fake/first: { price: { input: 2, output: 8 } }\n  fake/second: {}\nroles:\n  default: [fake/first, fake/second]\nrouting: { maxFilesBeforeEscalate: 1 }\n`;
async function completed(core: LiveCore, id: string) {
  let turn: Turn | undefined;
  await expect.poll(async () => {
    const response = await core.bridge.call("getTurn", { params: { id } });
    turn = response.ok ? Turn.parse(response.value) : undefined;
    return turn?.state;
  }, { timeout: 20000 }).toBe("completed");
  return turn!;
}

it("exposes actual chosen models, reasons and cost estimates through existing turn APIs and chat", async () => {
  const core = await startCore(cleanups, { models, replies: [{ pieces: ["done"], pauseMs: 0 }] });
  const created = await core.bridge.call("createSession", { body: { model: "fake/second" } });
  const session = Session.parse(created.ok ? created.value : undefined);
  const submitted = await core.bridge.call("createTurn", { params: { id: session.id }, body: { prompt: "Explain" } });
  const turn = Turn.parse(submitted.ok ? submitted.value : undefined);
  const ended = await completed(core, turn.id);
  expect(ended.routing?.at(-1)).toMatchObject({ model: "fake/second", reason: "pinned", role: "default", estimatedCost: null });
  expect(core.bodies[0]).toMatchObject({ model: "second" });
  await core.chat.select(session.id);
  expect(core.chat.state.messages.find((message) => message.role === "assistant")?.routing).toEqual(ended.routing);
});

it("selects and pins a child agent role without inheriting its parent's inferred model", async () => {
  const core = await startCore(cleanups, { models: (api) => models(api).replace("  default: [fake/first, fake/second]", "  default: [fake/first, fake/second]\n  research: [fake/second]"), replies: [
    { pieces: [], toolCalls: [{ id: "child", name: "task", args: { description: "Read the fixture", prompt: "Read src/a.ts and report.", agent: "context-gatherer" } }], pauseMs: 0 },
    { pieces: [], toolCalls: [{ id: "read", name: "read", args: { path: "src/a.ts" } }], pauseMs: 0 },
    { pieces: ["Child report"], pauseMs: 0 },
    { pieces: ["Parent report"], pauseMs: 0 },
  ], files: { "src/a.ts": "export const a = 1;" } });
  const created = await core.bridge.call("createSession", { body: { mode: "autopilot" } });
  const session = Session.parse(created.ok ? created.value : undefined);
  const submitted = await core.bridge.call("createTurn", { params: { id: session.id }, body: { prompt: "Delegate the fixture read" } });
  await completed(core, Turn.parse(submitted.ok ? submitted.value : undefined).id);
  expect(core.bodies.map((body) => (body as { model: string }).model)).toEqual(["first", "second", "second", "first"]);
});

it("keeps an inferred spec-task selection out of explicit pin fields inherited by child agents", async () => {
  const core = await startCore(cleanups, { models: (api) => models(api).replace("  default: [fake/first, fake/second]", "  default: [fake/first, fake/second]\n  backend: [fake/first]\n  research: [fake/second]"), replies: [
    { pieces: [], toolCalls: [{ id: "delegate", name: "task", args: { description: "Read fixture", prompt: "Report on src/a.ts.", agent: "context-gatherer" } }], pauseMs: 0 },
    { pieces: ["Child report"], pauseMs: 0 },
    { pieces: ["Task report"], pauseMs: 0 },
  ], files: {
    "src/a.ts": "export const a = 1;",
    "scripts/build.sh": "echo build-ok\n",
    "scripts/test.sh": "echo test-ok\n",
    ".mermaide/permissions.yaml": "version: 1\nrules:\n  - { kind: shell, pattern: 'sh scripts/*', decision: allow }\n",
    ".mermaide/specs/demo/requirements.md": "# Requirements\n\n### Requirement 1: Read\n\n#### Acceptance Criteria\n1. THE Demo SHALL read the fixture.\n",
    ".mermaide/specs/demo/tasks.md": "# Implementation Plan\n\n- [ ] 1. Read the fixture\n  - [ ] 1.1 Read src/a.ts\n    - _Requirements: 1.1_\n    - _Role: backend_\n",
    ".mermaide/specs/demo/spec.json": JSON.stringify({ version: 1, workflow: "requirements-first", phase: "executing", approvals: { requirements: null, design: null, tasks: null } }),
  } });
  const confirmed = await core.bridge.call("saveProject", { body: { text: JSON.stringify({ version: 1, build: "sh scripts/build.sh", test: "sh scripts/test.sh" }) + "\n", baseSha256: null } });
  expect(confirmed.ok).toBe(true);
  const started = await core.bridge.call("runSpecTask", { params: { id: "demo", task: "1.1" }, body: {} });
  expect(started.ok).toBe(true);
  await expect.poll(async () => {
    const result = await core.bridge.call("getSpecRun", { params: { id: "demo" } });
    return result.ok ? (result.value as { mode: string | null }).mode : "error";
  }, { timeout: 10000 }).toBeNull();
  expect(core.bodies.map((body) => (body as { model: string }).model)).toEqual(["first", "second", "first"]);
  expect(readFileSync(join(core.workspace, ".mermaide/specs/demo/tasks.md"), "utf8")).toContain("[x] 1.1");
});

it("records file growth but keeps the model through the following tool/model step", async () => {
  const core = await startCore(cleanups, { models, replies: [
    { pieces: [], toolCalls: [{ id: "write-a", name: "write", args: { path: "src/a.ts", content: "export const a = 1;" } }, { id: "write-b", name: "write", args: { path: "src/b.ts", content: "export const b = 2;" } }], pauseMs: 0 },
    { pieces: ["done"], pauseMs: 0 },
  ], files: { ".mermaide/permissions.yaml": "version: 1\nrules:\n  - { kind: write, pattern: 'src/**', decision: allow }\n" } });
  const created = await core.bridge.call("createSession", { body: { mode: "autopilot" } });
  const session = Session.parse(created.ok ? created.value : undefined);
  const submitted = await core.bridge.call("createTurn", { params: { id: session.id }, body: { prompt: "Write two files" } });
  const ended = await completed(core, Turn.parse(submitted.ok ? submitted.value : undefined).id);
  expect(core.bodies.map((body) => (body as { model: string }).model)).toEqual(["first", "first"]);
  expect(ended.routing?.some((decision) => decision.reason === "escalation-pending:file-growth")).toBe(true);
  expect(ended.routing?.at(-1)).toMatchObject({ model: "fake/first", reason: "task-pin" });
  expect(ended.routing?.[0]?.estimatedCost).toEqual(expect.any(Number));
});
