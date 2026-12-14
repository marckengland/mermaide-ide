// Task 3.3: Supervised and Autopilot sessions (R2.3, R2.4), the session status model with
// parallel sessions (R2.5), and one attention card model for questions, permission asks,
// reviews, budget pauses, and hook asks (R2.12). Runs the real engine on real SQLite.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ApprovalId, err, ok, type Attention, type EventEnvelope, type SessionId, type TurnId } from "@mermaide/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { questionTool, REJECTED_CHANGES_NOTE, REVIEW_IMPLICIT_REASON, REVIEW_REJECTED_REASON, type ModelClient, type ModelEvent, type ModelRequest, type ReviewGate, type ToolPolicy } from "../src/index.ts";
import { call, harness, ScriptedModel, stop, text, tool, toolCalls, untilAborted, type Harness } from "./support/scripted.ts";

const dirs: string[] = [];
const tempDir = () => {
  const dir = mkdtempSync(join(tmpdir(), "mermaide-modes-"));
  dirs.push(dir);
  return dir;
};
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function submit(h: Harness, prompt: string, sessionId: SessionId = h.sessionId): TurnId {
  const result = h.engine.turns.submit(sessionId, { prompt });
  if (!result.ok) throw new Error(result.error.message);
  return result.value.id;
}
const turnOf = (h: Harness, id: TurnId) => {
  const result = h.engine.turns.get(id);
  if (!result.ok) throw new Error(result.error.message);
  return result.value;
};
const statusOf = (h: Harness, sessionId: SessionId = h.sessionId) => {
  const result = h.engine.getSession(sessionId);
  if (!result.ok) throw new Error(result.error.message);
  return result.value.status;
};
const pending = (h: Harness): Attention[] => {
  const result = h.engine.turns.listAttention({});
  if (!result.ok) throw new Error(result.error.message);
  return result.value;
};
const collect = (h: Harness): EventEnvelope[] => {
  const seen: EventEnvelope[] = [];
  h.engine.events.subscribe((event) => seen.push(event));
  return seen;
};
/** The `mermaide.attention` events, as `kind:status`. */
const cardEvents = (seen: readonly EventEnvelope[]): string[] =>
  seen.flatMap((event) => {
    if (event.type !== "mermaide.attention" || typeof event.data !== "object" || event.data === null || !("attention" in event.data)) return [];
    const card = event.data.attention;
    return typeof card === "object" && card !== null && "kind" in card && "status" in card ? [`${String(card.kind)}:${String(card.status)}`] : [];
  });
const until = async (check: () => boolean, what: string): Promise<void> => {
  for (let i = 0; i < 400; i++) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`timed out waiting for ${what}`);
};

/** A tool that writes a file in `dir` and says so, like the write tool task 3.9 adds. */
const writeTool = (dir: string) =>
  tool({
    name: "write",
    effect: "side-effect",
    run: async (args) => {
      const { path, content } = typeof args === "object" && args !== null && "path" in args && "content" in args ? { path: String(args.path), content: String(args.content) } : { path: "out.txt", content: "" };
      writeFileSync(join(dir, path), content);
      return { output: `wrote ${path}`, editedFiles: [path] };
    },
  });

/**
 * A review gate that undoes a turn's changes from copies taken before the turn ran: a real
 * (small) stand-in for task 3.5's snapshots.
 */
function copyGate(dir: string, before: Record<string, string>): ReviewGate & { readonly calls: string[][] } {
  const calls: string[][] = [];
  return {
    calls,
    async reject({ files }) {
      calls.push([...files]);
      for (const file of files) {
        const original = before[file];
        if (original === undefined) return err({ kind: "unavailable", message: `No checkpoint for ${file}` });
        writeFileSync(join(dir, file), original);
      }
      return ok(undefined);
    },
  };
}

describe("Supervised mode (R2.3)", () => {
  it("pauses after a turn that edits files, with a review card, until the next message accepts the changes", async () => {
    const dir = tempDir();
    const model = new ScriptedModel([[call("w", "write", { path: "a.txt", content: "new" }), toolCalls], [text("Edited a.txt."), stop], [text("Second turn."), stop]]);
    const h = harness({ model, tools: [writeTool(dir)], mode: "supervised" });
    const seen = collect(h);
    const first = submit(h, "Edit a.txt");
    await h.engine.turns.whenIdle();
    expect(turnOf(h, first).state).toBe("awaiting_review");
    expect(statusOf(h)).toBe("awaiting_review");
    const [card] = pending(h);
    expect(card).toMatchObject({ kind: "review", sessionId: h.sessionId, turnId: first, status: "pending", detail: { files: ["a.txt"] }, allowText: false });
    // Without checkpoints (task 3.5) the Core can't undo the changes, so it only offers Approve.
    expect(card?.options.map((option) => option.id)).toEqual(["approve"]);
    if (!card) throw new Error("no review card");

    // Sending the next message accepts what's still awaiting review (design: "Supervised mode").
    const next = submit(h, "Next");
    expect(turnOf(h, first).state).toBe("completed");
    expect(h.store.transitions(first).at(-1)?.reason).toBe(REVIEW_IMPLICIT_REASON);
    expect(h.engine.turns.getAttention(card.id)).toMatchObject({ ok: true, value: { status: "answered", answer: { optionId: "approve", text: null } } });
    await h.engine.turns.whenIdle();
    expect(turnOf(h, next).state).toBe("completed");
    expect(cardEvents(seen)).toEqual(["review:pending", "review:answered"]);
    expect(statusOf(h)).toBe("completed");
  });

  it("finishes the review when its card is approved from any surface, once", async () => {
    const dir = tempDir();
    const model = new ScriptedModel([[call("w", "write", { path: "a.txt", content: "new" }), toolCalls], [text("done"), stop]]);
    const h = harness({ model, tools: [writeTool(dir)], mode: "supervised" });
    const seen = collect(h);
    const id = submit(h, "Edit");
    await h.engine.turns.whenIdle();
    const card = pending(h)[0];
    if (!card) throw new Error("no review card");
    // Two surfaces answer at once: the first resolves it, the same answer again returns the card.
    const [a, b] = await Promise.all([h.engine.turns.answerAttention(card.id, { optionId: "approve" }), h.engine.turns.answerAttention(card.id, { optionId: "approve" })]);
    expect(a).toMatchObject({ ok: true, value: { status: "answered" } });
    expect(b).toMatchObject({ ok: true, value: { status: "answered" } });
    expect(turnOf(h, id).state).toBe("completed");
    expect(cardEvents(seen)).toEqual(["review:pending", "review:answered"]);
    // Rejecting after it was approved is a conflict, and the route that doesn't go through the card agrees.
    expect(await h.engine.turns.answerAttention(card.id, { optionId: "approve", text: "x" })).toMatchObject({ ok: false, error: { kind: "invalid_input" } });
    expect(await h.engine.turns.reviewTurn(id, { decision: "approve" })).toMatchObject({ ok: false, error: { kind: "conflict" } });
    expect(pending(h)).toEqual([]);
  });

  it("rejects a turn's changes through the review gate, and tells the model at the start of the next turn", async () => {
    const dir = tempDir();
    writeFileSync(join(dir, "a.txt"), "original");
    const gate = copyGate(dir, { "a.txt": "original" });
    const model = new ScriptedModel([[call("w", "write", { path: "a.txt", content: "agent's version" }), toolCalls], [text("Changed it."), stop], [text("Understood."), stop]]);
    const h = harness({ model, tools: [writeTool(dir)], mode: "supervised", review: gate });
    const id = submit(h, "Rewrite a.txt");
    await h.engine.turns.whenIdle();
    expect(readFileSync(join(dir, "a.txt"), "utf8")).toBe("agent's version");
    const card = pending(h)[0];
    expect(card?.options.map((option) => option.id)).toEqual(["approve", "reject"]);
    if (!card) throw new Error("no review card");
    expect(await h.engine.turns.answerAttention(card.id, { optionId: "reject" })).toMatchObject({ ok: true, value: { status: "answered", answer: { optionId: "reject" } } });
    expect(gate.calls).toEqual([["a.txt"]]);
    expect(readFileSync(join(dir, "a.txt"), "utf8")).toBe("original");
    expect(turnOf(h, id).state).toBe("completed");
    expect(h.store.transitions(id).at(-1)?.reason).toBe(REVIEW_REJECTED_REASON);

    submit(h, "Try again, smaller");
    await h.engine.turns.whenIdle();
    const firstMessage = model.requests[2]?.messages.at(-1);
    expect(firstMessage?.content).toEqual([
      { type: "text", text: "Try again, smaller" },
      { type: "text", text: REJECTED_CHANGES_NOTE },
    ]);
  });

  it("keeps the review open when the changes can't be undone, and refuses to reject without a gate", async () => {
    const dir = tempDir();
    const failing: ReviewGate = { reject: async () => err({ kind: "unavailable", message: "The snapshot is gone" }) };
    const model = new ScriptedModel([[call("w", "write", { path: "a.txt", content: "x" }), toolCalls], [text("done"), stop]]);
    const h = harness({ model, tools: [writeTool(dir)], mode: "supervised", review: failing });
    const id = submit(h, "Edit");
    await h.engine.turns.whenIdle();
    const card = pending(h)[0];
    if (!card) throw new Error("no review card");
    expect(await h.engine.turns.answerAttention(card.id, { optionId: "reject" })).toEqual({ ok: false, error: { kind: "unavailable", message: "The snapshot is gone" } });
    expect(turnOf(h, id).state).toBe("awaiting_review");
    expect(pending(h).map((entry) => entry.id)).toEqual([card.id]);

    const noGate = harness({ model: new ScriptedModel([[call("w", "write", { path: "b.txt", content: "x" }), toolCalls], [text("done"), stop]]), tools: [writeTool(dir)], mode: "supervised" });
    const other = submit(noGate, "Edit");
    await noGate.engine.turns.whenIdle();
    expect(await noGate.engine.turns.reviewTurn(other, { decision: "reject" })).toMatchObject({ ok: false, error: { kind: "unavailable" } });
    const offered = pending(noGate)[0];
    if (!offered) throw new Error("no review card");
    expect(await noGate.engine.turns.answerAttention(offered.id, { optionId: "reject" })).toMatchObject({ ok: false, error: { kind: "invalid_input" } });
  });

  it("completes a Supervised turn that edited nothing, and applies a mode switched mid-session to the next turn", async () => {
    const dir = tempDir();
    const model = new ScriptedModel([[text("Just an answer."), stop], [call("w", "write", { path: "c.txt", content: "x" }), toolCalls], [text("done"), stop]]);
    const h = harness({ model, tools: [writeTool(dir)], mode: "autopilot" });
    expect(h.engine.updateSession(h.sessionId, { mode: "supervised" })).toMatchObject({ ok: true, value: { mode: "supervised" } });
    const answer = submit(h, "Explain");
    await h.engine.turns.whenIdle();
    expect(turnOf(h, answer).state).toBe("completed");
    const edit = submit(h, "Now edit");
    await h.engine.turns.whenIdle();
    expect(turnOf(h, edit).state).toBe("awaiting_review");
  });
});

describe("Autopilot mode (R2.4)", () => {
  it("keeps working through tool calls to the final answer, and leaves edits unreviewed", async () => {
    const dir = tempDir();
    const model = new ScriptedModel([
      [call("w1", "write", { path: "a.txt", content: "1" }), toolCalls],
      [call("w2", "write", { path: "b.txt", content: "2" }), toolCalls],
      [text("Both files written."), stop],
    ]);
    const h = harness({ model, tools: [writeTool(dir)], mode: "autopilot" });
    const id = submit(h, "Write two files");
    await h.engine.turns.whenIdle();
    expect(turnOf(h, id)).toMatchObject({ state: "completed", step: 3 });
    expect(pending(h)).toEqual([]);
    expect(statusOf(h)).toBe("completed");
  });

  it("stops at a permission ask with an attention card, and goes on once it's answered", async () => {
    const dir = tempDir();
    const ask: ToolPolicy = { decide: ({ name }) => (name === "write" ? "ask" : "allow") };
    const model = new ScriptedModel([[call("w", "write", { path: "a.txt", content: "1" }), toolCalls], [text("Written."), stop]]);
    const h = harness({ model, tools: [writeTool(dir)], policy: ask, mode: "autopilot" });
    const seen = collect(h);
    const id = submit(h, "Write");
    await h.engine.turns.whenIdle();
    expect(turnOf(h, id).state).toBe("awaiting_user");
    expect(statusOf(h)).toBe("awaiting_user");
    const card = pending(h)[0];
    const approvalId = turnOf(h, id).pendingApprovals[0]?.id;
    expect(card).toMatchObject({ kind: "permission", turnId: id, detail: { approvalId, toolName: "write", args: { path: "a.txt", content: "1" } } });
    expect(card?.options.map((option) => option.id)).toEqual(["allow", "deny"]);
    if (!card) throw new Error("no permission card");
    expect(await h.engine.turns.answerAttention(card.id, { optionId: "allow" })).toMatchObject({ ok: true, value: { status: "answered", answer: { optionId: "allow" } } });
    await h.engine.turns.whenIdle();
    expect(turnOf(h, id).state).toBe("completed");
    expect(readFileSync(join(dir, "a.txt"), "utf8")).toBe("1");
    // The approval behind the card is single use: the old route now finds nothing.
    expect(h.engine.turns.answer(ApprovalId.parse(approvalId), "allow")).toMatchObject({ ok: false, error: { kind: "not_found" } });
    expect(cardEvents(seen)).toEqual(["permission:pending", "permission:answered"]);
  });

  it("resolves the permission card when the approval is answered on the approval route", async () => {
    const dir = tempDir();
    const model = new ScriptedModel([[call("w", "write", { path: "a.txt", content: "1" }), toolCalls], [text("Not written."), stop]]);
    const h = harness({ model, tools: [writeTool(dir)], policy: { decide: () => "ask" } });
    const id = submit(h, "Write");
    await h.engine.turns.whenIdle();
    const card = pending(h)[0];
    if (!card || card.kind !== "permission") throw new Error("no permission card");
    expect(h.engine.turns.answer(card.detail.approvalId, "deny").ok).toBe(true);
    expect(h.engine.turns.getAttention(card.id)).toMatchObject({ ok: true, value: { status: "answered", answer: { optionId: "deny", text: null } } });
    // The same answer from another surface is fine; a different one is a conflict.
    expect(await h.engine.turns.answerAttention(card.id, { optionId: "deny" })).toMatchObject({ ok: true, value: { status: "answered" } });
    expect(await h.engine.turns.answerAttention(card.id, { optionId: "allow" })).toMatchObject({ ok: false, error: { kind: "conflict" } });
    await h.engine.turns.whenIdle();
    expect(turnOf(h, id).state).toBe("completed");
  });

  it("stops at its step limit and reports the session failed", async () => {
    const dir = tempDir();
    const model = new ScriptedModel(Array.from({ length: 5 }, (_, n) => [call(`w${n}`, "write", { path: `${n}.txt`, content: "x" }), toolCalls]));
    const h = harness({ model, tools: [writeTool(dir)], mode: "autopilot", limits: { maxSteps: 3 } });
    const id = submit(h, "Loop");
    await h.engine.turns.whenIdle();
    expect(turnOf(h, id)).toMatchObject({ state: "failed", error: "The turn reached its limit of 3 model calls" });
    expect(statusOf(h)).toBe("failed");
  });
});

describe("the question tool (R2.12)", () => {
  it("asks with an attention card, and the answer becomes the call's result", async () => {
    const model = new ScriptedModel([
      [call("q", "question", { question: "Which database?", options: [{ label: "SQLite" }, { label: "Postgres", description: "Needs a server" }] }), toolCalls],
      [text("SQLite it is."), stop],
    ]);
    const h = harness({ model, tools: [questionTool] });
    const seen = collect(h);
    const id = submit(h, "Set up storage");
    await h.engine.turns.whenIdle();
    expect(turnOf(h, id).state).toBe("awaiting_user");
    expect(statusOf(h)).toBe("awaiting_user");
    expect(h.store.toolCallsForTurn(id)[0]?.status).toBe("awaiting_answer");
    const card = pending(h)[0];
    expect(card).toMatchObject({
      kind: "question",
      summary: "Which database?",
      allowText: true,
      options: [
        { id: "o1", label: "SQLite" },
        { id: "o2", label: "Postgres", description: "Needs a server" },
      ],
    });
    if (!card) throw new Error("no question card");
    expect(await h.engine.turns.answerAttention(card.id, { optionId: "o9" })).toMatchObject({ ok: false, error: { kind: "invalid_input" } });
    expect(await h.engine.turns.answerAttention(card.id, { optionId: "o1", text: "keep it local" })).toMatchObject({ ok: true, value: { status: "answered" } });
    await h.engine.turns.whenIdle();
    expect(turnOf(h, id).state).toBe("completed");
    expect(model.requests[1]?.messages.at(-1)?.content).toEqual([{ type: "tool-result", callId: "q", output: 'The user chose "SQLite" and added: keep it local', isError: false }]);
    expect(cardEvents(seen)).toEqual(["question:pending", "question:answered"]);
    expect(statusOf(h)).toBe("completed");
  });

  it("takes a typed answer, fails a malformed question without a card, and cancels the card when the turn is aborted", async () => {
    const model = new ScriptedModel([
      [call("bad", "question", { options: [] }), toolCalls],
      [call("q", "question", { question: "Name the release?" }), toolCalls],
    ]);
    const h = harness({ model, tools: [questionTool] });
    const seen = collect(h);
    const id = submit(h, "Release");
    await h.engine.turns.whenIdle();
    expect(h.store.toolCallsForTurn(id)[0]).toMatchObject({ status: "failed", isError: true });
    const card = pending(h)[0];
    expect(card).toMatchObject({ kind: "question", options: [], allowText: true });
    if (!card) throw new Error("no question card");
    expect(await h.engine.turns.answerAttention(card.id, {})).toMatchObject({ ok: false, error: { kind: "invalid_input" } });
    expect(h.engine.turns.abort(id)).toMatchObject({ ok: true, value: { state: "interrupted" } });
    expect(h.engine.turns.getAttention(card.id)).toMatchObject({ ok: true, value: { status: "cancelled", answer: null } });
    expect(await h.engine.turns.answerAttention(card.id, { text: "v2" })).toMatchObject({ ok: false, error: { kind: "conflict" } });
    expect(cardEvents(seen)).toEqual(["question:pending", "question:cancelled"]);
  });

  it("keeps a pending card across a restart, and the answer continues the turn in the new Core", async () => {
    const path = join(tempDir(), "core.db");
    const first = harness({ path, model: new ScriptedModel([[call("q", "question", { question: "Ship it?", options: [{ label: "Yes" }, { label: "No" }], allowText: false }), toolCalls]]), tools: [questionTool] });
    const id = submit(first, "Release");
    await first.engine.turns.whenIdle();
    await first.engine.close();
    first.db.close();

    const model = new ScriptedModel([[text("Shipping."), stop]]);
    const second = harness({ path, sessionId: first.sessionId, model, tools: [questionTool] });
    second.engine.turns.recover();
    const card = pending(second)[0];
    expect(card).toMatchObject({ kind: "question", turnId: id, allowText: false });
    if (!card) throw new Error("the card didn't survive the restart");
    expect(await second.engine.turns.answerAttention(card.id, { text: "yes" })).toMatchObject({ ok: false, error: { kind: "invalid_input" } });
    expect(await second.engine.turns.answerAttention(card.id, { optionId: "o1" })).toMatchObject({ ok: true });
    await second.engine.turns.whenIdle();
    expect(turnOf(second, id).state).toBe("completed");
    second.db.close();
  });
});

describe("cards other parts of the Core raise (budget pauses, hook asks)", () => {
  it("raise a budget card once per source, show the session waiting, and tell the producer the answer", async () => {
    const h = harness({ model: new ScriptedModel([]) });
    const seen = collect(h);
    const raised = h.engine.turns.raiseAttention({
      kind: "budget",
      sessionId: h.sessionId,
      source: "daily:2026-09-27",
      summary: "This call would pass today's $5.00 budget.",
      detail: { budgetId: "daily", scope: "user", limitUsd: 5, spentUsd: 4.8, projectedUsd: 5.3 },
    });
    expect(raised).toMatchObject({ ok: true, value: { kind: "budget", status: "pending", turnId: null, allowText: false } });
    if (!raised.ok) return;
    expect(raised.value.options.map((option) => option.id)).toEqual(["raise", "allow_once", "cheaper", "stop"]);
    expect(h.engine.turns.raiseAttention({ kind: "budget", sessionId: h.sessionId, source: "daily:2026-09-27", summary: "again", detail: { budgetId: "daily", scope: "user", limitUsd: 5, spentUsd: 4.8, projectedUsd: 5.3 } })).toEqual(raised);
    expect(statusOf(h)).toBe("awaiting_user");
    const answered = h.engine.turns.whenResolved(raised.value.id);
    expect(await h.engine.turns.answerAttention(raised.value.id, { optionId: "cheaper" })).toMatchObject({ ok: true });
    expect(await answered).toMatchObject({ status: "answered", answer: { optionId: "cheaper", text: null } });
    expect(statusOf(h)).toBe("idle");
    expect(cardEvents(seen)).toEqual(["budget:pending", "budget:answered"]);
  });

  it("raise a hook card for a turn, and let its producer withdraw it", async () => {
    const h = harness({ model: new ScriptedModel([[text("ok"), stop]]) });
    const id = submit(h, "go");
    await h.engine.turns.whenIdle();
    const raised = h.engine.turns.raiseAttention({ kind: "hook", sessionId: h.sessionId, turnId: id, source: "pre-tool:1", summary: "The lint hook asks before running shell.", detail: { hook: "lint", event: "PreToolUse", toolName: "shell", reason: "Runs outside the workspace" } });
    expect(raised).toMatchObject({ ok: true, value: { kind: "hook", turnId: id, detail: { hook: "lint", toolName: "shell" } } });
    if (!raised.ok) return;
    expect(raised.value.options.map((option) => option.id)).toEqual(["allow", "deny"]);
    expect(statusOf(h)).toBe("awaiting_user");
    const withdrawn = h.engine.turns.whenResolved(raised.value.id);
    expect(h.engine.turns.cancelAttention(raised.value.id)).toMatchObject({ ok: true, value: { status: "cancelled" } });
    expect(await withdrawn).toMatchObject({ status: "cancelled" });
    expect(statusOf(h)).toBe("completed");
    // A card for a turn in another session, or no session, is refused.
    const other = h.engine.createSession({});
    if (!other.ok) return;
    expect(h.engine.turns.raiseAttention({ kind: "hook", sessionId: other.value.id, turnId: id, source: "x", summary: "s", detail: { hook: "h", event: "Stop", toolName: null, reason: null } })).toMatchObject({ ok: false, error: { kind: "not_found" } });
  });
});

/** A model that plays a different script per session prompt, so sessions can run side by side. */
class PerPromptModel implements ModelClient {
  readonly #scripts: Map<string, ((request: ModelRequest, signal: AbortSignal) => AsyncIterable<ModelEvent>)[]>;
  constructor(scripts: Record<string, ((request: ModelRequest, signal: AbortSignal) => AsyncIterable<ModelEvent>)[]>) {
    this.#scripts = new Map(Object.entries(scripts));
  }
  stream(request: ModelRequest, signal: AbortSignal): AsyncIterable<ModelEvent> {
    const first = request.messages[0]?.content[0];
    const prompt = first?.type === "text" ? first.text : "";
    const next = this.#scripts.get(prompt)?.shift();
    if (!next) throw new Error(`no script left for ${prompt}`);
    return next(request, signal);
  }
}
async function* events(...list: ModelEvent[]): AsyncGenerator<ModelEvent> {
  for (const event of list) {
    await Promise.resolve();
    yield event;
  }
}

describe("parallel sessions (R2.5)", () => {
  it("run side by side, each with its own status: working, waiting on the user, completed, failed", async () => {
    let release = (): void => undefined;
    const held = new Promise<void>((resolve) => (release = resolve));
    const model = new PerPromptModel({
      working: [
        async function* (_request, signal) {
          yield { type: "text-delta", text: "thinking…" };
          await Promise.race([held, untilAborted(signal)]);
          yield { type: "finish", reason: "stop" };
        },
      ],
      asking: [() => events({ type: "tool-call", callId: "q", name: "question", args: { question: "Which one?" } }, { type: "finish", reason: "tool-calls" }), () => events({ type: "text-delta", text: "Thanks." }, { type: "finish", reason: "stop" })],
      done: [() => events({ type: "text-delta", text: "Done." }, { type: "finish", reason: "stop" })],
      failing: [() => events({ type: "error", error: { class: "auth", retryable: false, message: "The key was refused" } })],
    });
    const h = harness({ model, tools: [questionTool] });
    const sessions: Record<string, SessionId> = {};
    for (const name of ["working", "asking", "done", "failing"]) {
      const created = h.engine.createSession({ title: name });
      if (!created.ok) throw new Error(created.error.message);
      sessions[name] = created.value.id;
      submit(h, name, created.value.id);
    }
    const status = (name: string) => statusOf(h, sessions[name] ?? h.sessionId);
    await until(() => status("asking") === "awaiting_user" && status("done") === "completed" && status("failing") === "failed", "the other sessions to settle");
    expect(status("working")).toBe("working");
    expect(status("asking")).toBe("awaiting_user");
    expect(pending(h).map((card) => [card.kind, card.sessionId])).toEqual([["question", sessions.asking]]);
    // The session list says the same, so every session tab can show it.
    expect(Object.fromEntries(h.engine.listSessions().filter((session) => session.id !== h.sessionId).map((session) => [session.title, session.status]))).toEqual({ working: "working", asking: "awaiting_user", done: "completed", failing: "failed" });
    release();
    await until(() => status("working") === "completed", "the held session to finish");
    const card = pending(h)[0];
    if (!card) throw new Error("no question card");
    expect(await h.engine.turns.answerAttention(card.id, { text: "the first" })).toMatchObject({ ok: true, value: { answer: { optionId: null, text: "the first" } } });
    await until(() => status("asking") === "completed", "the answered session to finish");
  });
});
