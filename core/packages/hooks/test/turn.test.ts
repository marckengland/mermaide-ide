// The hooks engine in real turns: the real Engine over SQLite with a scripted model, the real
// HookService and sandboxed CommandRunner. PreToolUse runs right before each call (so a hook sees
// the step's earlier calls' effects), a hook's ask is a permission card without "Always allow",
// PostToolUse sees only redacted output, agent actions reach the next model call as system
// reminders, UserPromptSubmit and Stop block, and hook asks outside a tool call are `hook` cards.
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Engine, ModelRequest } from "@mermaide/engine";
import type { Attention, TurnId } from "@mermaide/protocol";
import { afterAll, describe, expect, it } from "vitest";
import { call, harness, ScriptedModel, stop, text, tool, toolCalls, type Harness, type ScriptStep } from "../../engine/test/support/scripted.ts";
import { HookService } from "../src/index.ts";
import { agent, command, hookItem, setup } from "./support.ts";

const env = await setup();
afterAll(() => rmSync(env.base, { recursive: true, force: true }));
const read = (file: string) => readFileSync(join(env.ws, file), "utf8");
/** A GitHub token shape the Core's redactor knows. */
const TOKEN = "ghp_0123456789abcdefghijABCDEFGHIJ012345";

/** A side-effect tool that creates `name` in the workspace. */
const touch = tool({
  name: "touch",
  effect: "side-effect",
  permissions: (args) => [{ kind: "write", target: String((args as { name?: unknown }).name) }],
  run: (args) => {
    const name = String((args as { name?: unknown }).name);
    writeFileSync(join(env.ws, name), "x");
    return Promise.resolve({ output: `created ${name}`, editedFiles: [name] });
  },
});
/** A read-only tool whose output has a secret in it. */
const leak = tool({ name: "leak", effect: "read-only", run: () => Promise.resolve({ output: `config: token=${TOKEN}` }) });

function start(items: Parameters<typeof env.engine>[0], script: readonly ScriptStep[]): { readonly h: Harness; readonly model: ScriptedModel; readonly service: HookService } {
  let host: Engine | undefined;
  const ready = (): Engine => {
    if (!host) throw new Error("the engine isn't ready");
    return host;
  };
  const service = new HookService({ engine: env.engine(items), workspace: env.ws, attention: { raiseAttention: (input) => ready().turns.raiseAttention(input), whenResolved: (id, signal) => ready().turns.whenResolved(id, signal) } });
  const model = new ScriptedModel(script);
  const h = harness({ model, tools: [touch, leak], hooks: service, redactor: env.redactor });
  host = h.engine;
  return { h, model, service };
}

function submit(h: Harness, prompt: string): TurnId {
  const result = h.engine.turns.submit(h.sessionId, { prompt });
  if (!result.ok) throw new Error(result.error.message);
  return result.value.id;
}
const turnOf = (h: Harness, id: TurnId) => {
  const result = h.engine.turns.get(id);
  if (!result.ok) throw new Error(result.error.message);
  return result.value;
};
const pending = (h: Harness): Attention[] => {
  const result = h.engine.turns.listAttention({});
  if (!result.ok) throw new Error(result.error.message);
  return result.value;
};
async function nextCard(h: Harness): Promise<Attention> {
  for (let i = 0; i < 200; i += 1) {
    const [card] = pending(h);
    if (card) return card;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error("no attention card was raised");
}
/** Every text the model was sent in a request. */
const texts = (request: ModelRequest | undefined): string[] =>
  (request?.messages ?? []).flatMap((message) => message.content.flatMap((part) => (part.type === "text" ? [part.text] : part.type === "tool-result" ? [part.output] : [])));

describe.skipIf(process.platform === "win32")("hooks in turns", () => {
  it("PreToolUse runs right before each call, so it sees the step's earlier calls' effects", async () => {
    const { h } = start([hookItem("order", [command("order", "PreToolUse", "if [ -f first.txt ]; then echo seen >> order.txt; else echo missing >> order.txt; fi", { matcher: "^touch$" })])], [
      [call("a", "touch", { name: "first.txt" }), call("b", "touch", { name: "second.txt" }), toolCalls],
      [text("Done."), stop],
    ]);
    const id = submit(h, "make two files");
    await h.engine.turns.whenIdle();
    expect(turnOf(h, id).state).toBe("completed");
    expect(read("order.txt")).toBe("missing\nseen\n");
  });

  it("a PreToolUse ask is a permission card with the hook's reason and no Always allow; Allow runs the call once", async () => {
    const { h, model } = start([hookItem("guard", [command("release", "PreToolUse", `echo x >> asked.txt; printf '%s' '{"permissionDecision":"ask","permissionDecisionReason":"touches the release config"}'`, { matcher: "touch" })])], [
      [call("a", "touch", { name: "release.cfg" }), toolCalls],
      [text("Done."), stop],
    ]);
    const id = submit(h, "edit the release config");
    await h.engine.turns.whenIdle();
    expect(turnOf(h, id).state).toBe("awaiting_user");
    expect(existsSync(join(env.ws, "release.cfg"))).toBe(false);
    const card = await nextCard(h);
    if (card.kind !== "permission") throw new Error(`expected a permission card, got ${card.kind}`);
    expect(card.options.map((option) => option.id)).toEqual(["allow", "deny"]);
    expect(card.detail).toMatchObject({ toolName: "touch", hook: "release", reason: "touches the release config" });
    expect(card.detail.rules ?? []).toEqual([]);
    expect((await h.engine.turns.answerAttention(card.id, { optionId: "allow" })).ok).toBe(true);
    await h.engine.turns.whenIdle();
    expect(turnOf(h, id).state).toBe("completed");
    expect(read("release.cfg")).toBe("x");
    // The approval answered the hook: it didn't ask again.
    expect(read("asked.txt")).toBe("x\n");
    expect(model.requests).toHaveLength(2);
  });

  it("a PreToolUse deny keeps the call from running, with the hook's reason for the model", async () => {
    const { h, model } = start([hookItem("deny", [command("protect", "PreToolUse", `printf '%s' '{"permissionDecision":"deny","permissionDecisionReason":"protected path"}'`)])], [
      [call("a", "touch", { name: "protected.txt" }), toolCalls],
      [text("Blocked."), stop],
    ]);
    const id = submit(h, "touch it");
    await h.engine.turns.whenIdle();
    expect(existsSync(join(env.ws, "protected.txt"))).toBe(false);
    expect(h.store.toolCallsForTurn(id)[0]).toMatchObject({ status: "denied", output: "Blocked by a PreToolUse hook: protected path" });
    expect(texts(model.requests[1])).toContain("Blocked by a PreToolUse hook: protected path");
  });

  it("PostToolUse sees only the redacted output, and its exit-2 stderr follows the result", async () => {
    const { h, model } = start([hookItem("post", [command("scan", "PostToolUse", "cat > post.json; echo 'found a token in the output' >&2; exit 2", { matcher: "leak" })])], [
      [call("a", "leak"), toolCalls],
      [text("Done."), stop],
    ]);
    submit(h, "read the config");
    await h.engine.turns.whenIdle();
    const stdin = read("post.json");
    expect(stdin).not.toContain(TOKEN);
    expect(JSON.parse(stdin)).toMatchObject({ hook_event_name: "PostToolUse", tool_name: "leak", tool_response: { output: expect.stringContaining("[redacted:"), isError: false } });
    const results = texts(model.requests[1]).join("\n");
    expect(results).toContain("PostToolUse hook: found a token in the output");
    expect(results).not.toContain(TOKEN);
  });

  it("an agent action reaches the next model call as a system reminder", async () => {
    const { h, model } = start([hookItem("remind", [agent("tests", "PostToolUse", "Run the related tests before you finish.", "touch")])], [
      [call("a", "touch", { name: "reminded.txt" }), toolCalls],
      [text("Done."), stop],
    ]);
    submit(h, "touch it");
    await h.engine.turns.whenIdle();
    expect(texts(model.requests[0]).join("\n")).not.toContain("Run the related tests");
    expect(texts(model.requests[1])).toContain("<system-reminder>\nRun the related tests before you finish.\n</system-reminder>");
  });

  it("UserPromptSubmit exit 2 blocks the prompt: the model gets the reason, not the prompt", async () => {
    const { h, model } = start([hookItem("prompt", [command("secrets", "UserPromptSubmit", "echo 'the prompt names a production host' >&2; exit 2")])], [[text("It was blocked."), stop]]);
    const id = submit(h, "deploy to prod-db-7");
    await h.engine.turns.whenIdle();
    expect(turnOf(h, id).state).toBe("completed");
    const sent = texts(model.requests[0]).join("\n");
    expect(sent).toContain("blocked by a UserPromptSubmit hook");
    expect(sent).toContain("the prompt names a production host");
    expect(sent).not.toContain("prod-db-7");
  });

  it("a UserPromptSubmit ask is a hook card; Deny blocks the prompt", async () => {
    const { h, model } = start([hookItem("prompt", [command("confirm", "UserPromptSubmit", `printf '%s' '{"permissionDecision":"ask","permissionDecisionReason":"this prompt starts a deploy"}'`)])], [[text("Not deployed."), stop]]);
    const id = submit(h, "deploy it");
    const card = await nextCard(h);
    expect(card).toMatchObject({ kind: "hook", turnId: id, detail: { hook: "confirm", event: "UserPromptSubmit", reason: "this prompt starts a deploy" } });
    expect(card.options.map((option) => option.id)).toEqual(["allow", "deny"]);
    expect((await h.engine.turns.answerAttention(card.id, { optionId: "deny" })).ok).toBe(true);
    await h.engine.turns.whenIdle();
    expect(texts(model.requests[0]).join("\n")).toContain("The user didn't allow it. this prompt starts a deploy");
  });

  it("a PreTaskExec ask from the spec engine is a hook card in the task's session", async () => {
    const { h, service } = start([hookItem("task", [command("confirm", "PreTaskExec", `printf '%s' '{"permissionDecision":"ask","permissionDecisionReason":"the task runs migrations"}'`)])], []);
    const verdict = service.taskStarting({ sessionId: h.sessionId, task: { spec: "demo", id: "1.1" } });
    const card = await nextCard(h);
    expect(card).toMatchObject({ kind: "hook", sessionId: h.sessionId, turnId: null, detail: { hook: "confirm", event: "PreTaskExec", reason: "the task runs migrations" } });
    expect((await h.engine.turns.answerAttention(card.id, { optionId: "allow" })).ok).toBe(true);
    expect(await verdict).toEqual({ decision: "run" });
  });

  it("a Stop hook's exit 2 keeps the turn going once; the recursion guard lets it end", async () => {
    const { h, model } = start([hookItem("stop", [command("tests", "Stop", "echo '1 test failing' >&2; exit 2")])], [
      [text("Done."), stop],
      [text("Fixed it."), stop],
    ]);
    const id = submit(h, "finish up");
    await h.engine.turns.whenIdle();
    expect(turnOf(h, id).state).toBe("completed");
    expect(model.requests).toHaveLength(2);
    expect(texts(model.requests[1]).join("\n")).toContain("A Stop hook kept the turn from ending. Address this, then answer again:\n1 test failing");
  });

  it("the IDE's echo of an agent edit carries the turn's session", async () => {
    const { h, service } = start([hookItem("save", [agent("review", "PostFileSave", "Review the saved file.")])], [
      [call("a", "touch", { name: "edited.txt" }), toolCalls],
      [text("Done."), stop],
    ]);
    submit(h, "touch it");
    await h.engine.turns.whenIdle();
    service.acceptFileEvents([{ trigger: "PostFileSave", path: "edited.txt" }]);
    await service.idle();
    expect(await service.reminders(h.sessionId)).toEqual([{ text: "Review the saved file.", cause: { hooks: ["hook:save/review"], depth: 1 } }]);
  });
});
