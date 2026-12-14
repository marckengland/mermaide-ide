// Permission cards driven by the real policy (task 3.6, R10.1–R10.2, R10.6): the write tool's
// calls go through `@mermaide/policy`, an ask becomes a card that shows the rule "Always allow"
// would save, and the answer writes it to the file the user picked. Real engine, real SQLite, a
// real workspace on disk.
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { initShellParser, PolicyEngine, type GitInfo } from "@mermaide/policy";
import type { Attention, SessionId, TurnId } from "@mermaide/protocol";
import { parse } from "yaml";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { policyToolPolicy, type ToolPolicy } from "../src/index.ts";
import { writeFileTool } from "./support/write-tool.ts";
import { call, harness, ScriptedModel, stop, text, tool, toolCalls, type Harness } from "./support/scripted.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
beforeAll(async () => {
  await initShellParser();
});

const git: GitInfo = { defaultBranches: () => ["main"], currentBranch: () => "feature" };

function setup(): { workspace: string; userDir: string; policy: ToolPolicy } {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "mermaide-permissions-")));
  dirs.push(root);
  const workspace = join(root, "workspace");
  const userDir = join(root, "home", ".mermaide");
  mkdirSync(workspace, { recursive: true });
  const engine = PolicyEngine.createSync({ workspace, userConfigDir: userDir, home: join(root, "home"), git, tempDirs: [join(root, "scratch")] });
  return { workspace, userDir, policy: policyToolPolicy(engine) };
}

function submit(h: Harness, prompt: string, sessionId: SessionId = h.sessionId): TurnId {
  const result = h.engine.turns.submit(sessionId, { prompt });
  if (!result.ok) throw new Error(result.error.message);
  return result.value.id;
}
const stateOf = (h: Harness, id: TurnId) => {
  const result = h.engine.turns.get(id);
  if (!result.ok) throw new Error(result.error.message);
  return result.value.state;
};
const pending = (h: Harness): Attention[] => {
  const result = h.engine.turns.listAttention({});
  if (!result.ok) throw new Error(result.error.message);
  return result.value;
};
const onlyPermission = (h: Harness): Extract<Attention, { kind: "permission" }> => {
  const [card, ...rest] = pending(h);
  if (!card || card.kind !== "permission" || rest.length > 0) throw new Error(`expected one permission card, got ${JSON.stringify(pending(h))}`);
  return card;
};
/** The tool results the model was sent in its last request. */
const lastToolResults = (model: ScriptedModel): string[] =>
  (model.requests.at(-1)?.messages ?? []).flatMap((message) => message.content.flatMap((part) => (part.type === "tool-result" ? [part.output] : [])));

describe("permission cards from the policy", () => {
  it("asks before a write, shows the rule, and 'Always allow in this workspace' saves it so the next write runs", async () => {
    const { workspace, policy } = setup();
    const model = new ScriptedModel([
      [call("w1", "write", { path: "notes/a.md", content: "one" }), toolCalls],
      [text("Written."), stop],
      [call("w2", "write", { path: "notes/a.md", content: "two" }), toolCalls],
      [text("Written again."), stop],
    ]);
    const h = harness({ model, tools: [writeFileTool(workspace)], policy });
    const first = submit(h, "Write the note");
    await h.engine.turns.whenIdle();
    expect(stateOf(h, first)).toBe("awaiting_user");
    const card = onlyPermission(h);
    expect(card.options.map((option) => option.id)).toEqual(["allow", "deny", "always_workspace", "always_user"]);
    expect(card.detail).toMatchObject({ toolName: "write", reason: expect.stringContaining("no rule allows write notes/a.md"), rules: [{ kind: "write", pattern: "notes/a.md", decision: "allow" }] });
    expect(card.summary).toContain("no rule allows write notes/a.md");

    expect(await h.engine.turns.answerAttention(card.id, { optionId: "always_workspace" })).toMatchObject({ ok: true, value: { status: "answered" } });
    await h.engine.turns.whenIdle();
    expect(stateOf(h, first)).toBe("completed");
    expect(readFileSync(join(workspace, "notes", "a.md"), "utf8")).toBe("one");
    expect(parse(readFileSync(join(workspace, ".mermaide", "permissions.yaml"), "utf8"))).toEqual({ version: 1, rules: [{ kind: "write", pattern: "notes/a.md", decision: "allow" }] });

    const second = submit(h, "Write it again");
    await h.engine.turns.whenIdle();
    expect(stateOf(h, second)).toBe("completed");
    expect(pending(h)).toEqual([]);
    expect(readFileSync(join(workspace, "notes", "a.md"), "utf8")).toBe("two");
  });

  it("'Always allow everywhere' writes the user's file instead", async () => {
    const { workspace, userDir, policy } = setup();
    const model = new ScriptedModel([[call("w", "write", { path: "a.txt", content: "1" }), toolCalls], [text("Done."), stop]]);
    const h = harness({ model, tools: [writeFileTool(workspace)], policy });
    submit(h, "Write");
    await h.engine.turns.whenIdle();
    const card = onlyPermission(h);
    expect((await h.engine.turns.answerAttention(card.id, { optionId: "always_user" })).ok).toBe(true);
    await h.engine.turns.whenIdle();
    expect(parse(readFileSync(join(userDir, "permissions.yaml"), "utf8"))).toEqual({ version: 1, rules: [{ kind: "write", pattern: "a.txt", decision: "allow" }] });
    expect(() => readFileSync(join(workspace, ".mermaide", "permissions.yaml"))).toThrow();
  });

  it("denies a write outside the workspace with no card, and tells the model why", async () => {
    const { workspace, policy } = setup();
    const model = new ScriptedModel([[call("w", "write", { path: "../escape.txt", content: "x" }), toolCalls], [text("I can't write there."), stop]]);
    const h = harness({ model, tools: [writeFileTool(workspace)], policy });
    const id = submit(h, "Write outside");
    await h.engine.turns.whenIdle();
    expect(stateOf(h, id)).toBe("completed");
    expect(pending(h)).toEqual([]);
    expect(lastToolResults(model)).toEqual([expect.stringMatching(/^Denied by policy: Writing outside the workspace and its worktrees isn't allowed/)]);
  });

  it("a tool that doesn't declare what it changes asks without 'Always allow', and Allow still works", async () => {
    const { policy } = setup();
    let ran = 0;
    const opaque = tool({ name: "deploy", effect: "side-effect", run: async () => ({ output: `ran ${++ran}` }) });
    const model = new ScriptedModel([[call("d", "deploy"), toolCalls], [text("Deployed."), stop]]);
    const h = harness({ model, tools: [opaque], policy });
    const id = submit(h, "Deploy");
    await h.engine.turns.whenIdle();
    const card = onlyPermission(h);
    expect(card.options.map((option) => option.id)).toEqual(["allow", "deny"]);
    expect(card.detail.reason).toMatch(/doesn't say what it changes/);
    expect(await h.engine.turns.answerAttention(card.id, { optionId: "always_workspace" })).toMatchObject({ ok: false, error: { kind: "invalid_input" } });
    expect((await h.engine.turns.answerAttention(card.id, { optionId: "allow" })).ok).toBe(true);
    await h.engine.turns.whenIdle();
    expect(stateOf(h, id)).toBe("completed");
    expect(ran).toBe(1);
  });

  it("a save that fails leaves the card pending, and Allow still answers it", async () => {
    const { workspace, policy } = setup();
    const model = new ScriptedModel([[call("w", "write", { path: "a.txt", content: "1" }), toolCalls], [text("Done."), stop]]);
    const h = harness({ model, tools: [writeFileTool(workspace)], policy });
    const id = submit(h, "Write");
    await h.engine.turns.whenIdle();
    const card = onlyPermission(h);
    expect(card.options.map((option) => option.id)).toContain("always_workspace");
    // Someone breaks the workspace's permissions.yaml meanwhile: it's never overwritten.
    mkdirSync(join(workspace, ".mermaide"), { recursive: true });
    writeFileSync(join(workspace, ".mermaide", "permissions.yaml"), "version: 9\n");
    expect(await h.engine.turns.answerAttention(card.id, { optionId: "always_workspace" })).toMatchObject({ ok: false, error: { kind: "unavailable", message: expect.stringMatching(/The rule wasn't saved/) } });
    expect(onlyPermission(h).status).toBe("pending");
    expect(readFileSync(join(workspace, ".mermaide", "permissions.yaml"), "utf8")).toBe("version: 9\n");
    expect((await h.engine.turns.answerAttention(card.id, { optionId: "allow" })).ok).toBe(true);
    await h.engine.turns.whenIdle();
    expect(stateOf(h, id)).toBe("completed");
  });
});

describe("permission asks outside a tool call (task 5.5's verifier)", () => {
  it("raises a card with its own approval id and rules; 'Always allow' saves the rule and answers it; it can be withdrawn", async () => {
    const { workspace, policy } = setup();
    const h = harness({ model: new ScriptedModel([]), tools: [], policy });
    const rules = [{ kind: "shell" as const, pattern: "sh ./scripts/test.sh", decision: "allow" as const }];
    const asked = h.engine.turns.askPermission({ sessionId: h.sessionId, toolName: "shell", args: { command: "sh ./scripts/test.sh", cwd: workspace }, purpose: "Verifying task 1.1 of demo runs its test check: `sh ./scripts/test.sh`.", reason: "no rule allows it", rules });
    if (!asked.ok) throw new Error(asked.error.message);
    const card = onlyPermission(h);
    expect(card).toMatchObject({ id: asked.value.id, turnId: null, summary: "Verifying task 1.1 of demo runs its test check: `sh ./scripts/test.sh`. no rule allows it", detail: { toolCallId: null, toolName: "shell", rules } });
    expect(card.options.map((option) => option.id)).toEqual(["allow", "deny", "always_workspace", "always_user"]);
    expect(h.engine.getSession(h.sessionId)).toMatchObject({ ok: true, value: { status: "awaiting_user" } });
    // The approvals route answers tool calls only.
    expect(h.engine.turns.answer(card.detail.approvalId, "allow")).toMatchObject({ ok: false, error: { kind: "not_found" } });
    const resolved = h.engine.turns.whenResolved(card.id);
    expect(await h.engine.turns.answerAttention(card.id, { optionId: "always_workspace" })).toMatchObject({ ok: true, value: { status: "answered" } });
    expect(await resolved).toMatchObject({ status: "answered", answer: { optionId: "always_workspace" } });
    expect(parse(readFileSync(join(workspace, ".mermaide", "permissions.yaml"), "utf8"))).toEqual({ version: 1, rules });
    expect(pending(h)).toEqual([]);

    const again = h.engine.turns.askPermission({ sessionId: h.sessionId, toolName: "shell", args: { command: "make lint" }, purpose: "Verifying task 1.1 of demo runs its lint check: `make lint`." });
    if (!again.ok) throw new Error(again.error.message);
    expect(again.value.kind === "permission" && again.value.detail.approvalId).not.toBe(card.detail.approvalId);
    expect(h.engine.turns.cancelAttention(again.value.id)).toMatchObject({ ok: true, value: { status: "cancelled" } });
    expect(await h.engine.turns.answerAttention(again.value.id, { optionId: "allow" })).toMatchObject({ ok: false, error: { kind: "conflict" } });
  });
});
