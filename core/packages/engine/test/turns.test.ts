import { appendFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ApprovalId, TurnId as TurnIdSchema, type EventEnvelope, type TurnId } from "@mermaide/protocol";
import { wrapUntrusted } from "@mermaide/policy";
import { createSessionStore, StoreError, type TurnStore } from "@mermaide/storage";
import { afterEach, describe, expect, it } from "vitest";
import {
  CONTEXT_WINDOW_OVERFLOW_NO_RECOVERY_MESSAGE,
  CRASH_REPAIR_CONTENT,
  CUT_OFF_CONTENT,
  Engine,
  MAX_TOKENS_INCOMPLETE_TURN_MESSAGE,
  MAX_TOKENS_RECOVERY_NUDGE,
  ProviderFailure,
  TURN_ABORTED_GUIDANCE,
  type ModelEvent,
} from "../src/index.ts";
import { appendTool, call, forever, harness, maxTokens, ScriptedModel, stop, text, tool, toolCalls, untilAborted, type Harness } from "./support/scripted.ts";

const dirs: string[] = [];
const tempDir = () => {
  const dir = mkdtempSync(join(tmpdir(), "mermaide-turns-"));
  dirs.push(dir);
  return dir;
};
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const lines = (path: string): string[] => {
  try {
    return readFileSync(path, "utf8").split("\n").filter(Boolean);
  } catch {
    return [];
  }
};

function submit(h: Harness, prompt: string, extra: Record<string, unknown> = {}): TurnId {
  const result = h.engine.turns.submit(h.sessionId, { prompt, ...extra });
  if (!result.ok) throw new Error(result.error.message);
  return result.value.id;
}

const turnOf = (h: Harness, id: TurnId) => {
  const result = h.engine.turns.get(id);
  if (!result.ok) throw new Error(result.error.message);
  return result.value;
};

const collect = (h: Harness): EventEnvelope[] => {
  const seen: EventEnvelope[] = [];
  h.engine.events.subscribe((event) => seen.push(event));
  return seen;
};

const states = (h: Harness, id: TurnId) => h.store.transitions(id).map((transition) => transition.to);

const providerError = (klass: "server" | "auth" | "network" | "context_window_exceeded", retryable: boolean): ModelEvent => ({
  type: "error",
  error: { class: klass, retryable, message: `${klass} failure` },
});

const until = async (check: () => boolean, what: string): Promise<void> => {
  for (let i = 0; i < 400; i++) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`timed out waiting for ${what}`);
};

describe("a turn without tools", () => {
  it("runs queued → preparing → calling_model → completed and saves history", async () => {
    const model = new ScriptedModel([[text("Hel"), text("lo"), stop]]);
    const h = harness({ model });
    const seen = collect(h);
    const id = submit(h, "Say hello");
    await h.engine.turns.whenIdle();

    expect(turnOf(h, id)).toMatchObject({ state: "completed", step: 1, error: null, pendingApprovals: [] });
    expect(states(h, id)).toEqual(["queued", "preparing", "calling_model", "completed"]);
    expect(h.store.history(h.sessionId)).toEqual([
      { role: "user", content: [{ type: "text", text: "Say hello" }] },
      { role: "assistant", content: [{ type: "text", text: "Hello" }] },
    ]);
    expect(model.requests[0]?.messages).toEqual([{ role: "user", content: [{ type: "text", text: "Say hello" }] }]);
    expect(seen.filter((event) => event.type === "turn.delta").map((event) => event.data)).toEqual([
      { sessionId: h.sessionId, turnId: id, step: 1, text: "Hel" },
      { sessionId: h.sessionId, turnId: id, step: 1, text: "lo" },
    ]);
    expect(h.engine.getSession(h.sessionId)).toMatchObject({ ok: true, value: { status: "completed" } });
  });

  it("refuses to queue a turn when no model is configured", () => {
    const h = harness({});
    expect(h.engine.turns.submit(h.sessionId, { prompt: "hi" })).toEqual({ ok: false, error: { kind: "unavailable", message: "No model provider is configured" } });
  });

  it("validates the request and the session", () => {
    const h = harness({ model: new ScriptedModel([]) });
    expect(h.engine.turns.submit(h.sessionId, { prompt: "" })).toMatchObject({ ok: false, error: { kind: "invalid_input" } });
    expect(h.engine.turns.submit(h.sessionId, { prompt: "x", operationKey: " padded" })).toMatchObject({
      ok: false,
      error: { kind: "invalid_input", message: expect.stringContaining("leading or trailing whitespace") },
    });
    expect(h.engine.turns.submit(h.sessionId, { prompt: "x", operationKey: "a\u0007" })).toMatchObject({ ok: false, error: { kind: "invalid_input" } });
    expect(h.engine.turns.submit(h.sessionId, { prompt: "x", operationKey: "é".repeat(65) })).toMatchObject({ ok: false, error: { kind: "invalid_input" } });
  });
});

describe("operation keys", () => {
  it("return the same turn for the same key and prompt, and conflict for a different prompt", async () => {
    const model = new ScriptedModel([[text("ok"), stop]]);
    const h = harness({ model });
    const first = submit(h, "do it", { operationKey: "op-1" });
    const again = submit(h, "do it", { operationKey: "op-1" });
    expect(again).toBe(first);
    expect(h.engine.turns.submit(h.sessionId, { prompt: "something else", operationKey: "op-1" })).toMatchObject({ ok: false, error: { kind: "conflict" } });
    await h.engine.turns.whenIdle();
    expect(model.requests).toHaveLength(1);
    expect(h.engine.turns.list(h.sessionId)).toMatchObject({ ok: true, value: [{ id: first, operationKey: "op-1" }] });
  });
});

describe("tool calls", () => {
  it("runs tools, saves results in call order before the next model call, and passes a stable idempotency key", async () => {
    const dir = tempDir();
    const log = join(dir, "writes.log");
    const model = new ScriptedModel([[text("Reading."), call("c1", "read"), call("c2", "write", { n: 1 }), toolCalls], [text("Done"), stop]]);
    const read = tool({ name: "read", effect: "read-only", run: async () => ({ output: "file contents" }) });
    const h = harness({ model, tools: [read, appendTool("write", log)] });
    const id = submit(h, "go");
    await h.engine.turns.whenIdle();

    expect(turnOf(h, id)).toMatchObject({ state: "completed", step: 2 });
    expect(states(h, id)).toEqual(["queued", "preparing", "calling_model", "running_tools", "calling_model", "completed"]);
    const history = h.store.history(h.sessionId);
    expect(history[1]).toEqual({
      role: "assistant",
      content: [
        { type: "text", text: "Reading." },
        { type: "tool-call", callId: "c1", name: "read", args: {} },
        { type: "tool-call", callId: "c2", name: "write", args: { n: 1 } },
      ],
    });
    expect(history[2]).toEqual({
      role: "user",
      content: [
        { type: "tool-result", callId: "c1", output: wrapUntrusted("file contents"), isError: false },
        { type: "tool-result", callId: "c2", output: wrapUntrusted("write done"), isError: false },
      ],
    });
    expect(model.requests[1]?.messages).toEqual(history.slice(0, 3));
    const calls = h.store.toolCallsForTurn(id);
    expect(calls.map((c) => [c.name, c.status, c.effect])).toEqual([
      ["read", "completed", "read-only"],
      ["write", "completed", "side-effect"],
    ]);
    const written = lines(log).map((line): unknown => JSON.parse(line));
    expect(written).toEqual([{ args: { n: 1 }, key: calls[1]?.idempotencyKey }]);
    expect(calls[1]?.idempotencyKey).toMatch(/^[0-9a-f]{64}$/);
  });

  it("gates calls: parallel reads overlap, a side-effect call runs alone and in order", async () => {
    const order: string[] = [];
    const gates = new Map<string, () => void>();
    const blocking = (name: string, effect: "read-only" | "side-effect") =>
      tool({
        name,
        effect,
        run: async () => {
          order.push(`start ${name}`);
          await new Promise<void>((resolve) => gates.set(name, resolve));
          order.push(`end ${name}`);
          return { output: name };
        },
      });
    const model = new ScriptedModel([[call("1", "readA"), call("2", "readB"), call("3", "write"), call("4", "readC"), toolCalls], [stop]]);
    const h = harness({ model, tools: [blocking("readA", "read-only"), blocking("readB", "read-only"), blocking("write", "side-effect"), blocking("readC", "read-only")] });
    const id = submit(h, "go");
    await until(() => gates.has("readA") && gates.has("readB"), "both reads to start");
    expect(order).toEqual(["start readA", "start readB"]);
    gates.get("readB")?.();
    gates.get("readA")?.();
    await until(() => gates.has("write"), "write to start");
    expect(gates.has("readC")).toBe(false);
    gates.get("write")?.();
    await until(() => gates.has("readC"), "readC to start");
    gates.get("readC")?.();
    await h.engine.turns.whenIdle();
    expect(order).toEqual(["start readA", "start readB", "end readB", "end readA", "start write", "end write", "start readC", "end readC"]);
    expect(h.store.history(h.sessionId)[2]?.content.map((part) => (part.type === "tool-result" ? part.output : ""))).toEqual(["readA", "readB", "write", "readC"].map(wrapUntrusted));
    expect(turnOf(h, id).state).toBe("completed");
  });

  it("answers an unknown tool with an error result and keeps going", async () => {
    const model = new ScriptedModel([[call("x", "nope"), toolCalls], [text("sorry"), stop]]);
    const h = harness({ model });
    const id = submit(h, "go");
    await h.engine.turns.whenIdle();
    expect(turnOf(h, id).state).toBe("completed");
    expect(h.store.history(h.sessionId)[2]).toEqual({ role: "user", content: [{ type: "tool-result", callId: "x", output: "Unknown tool: nope", isError: true }] });
  });

  it("turns a thrown tool error and a tool timeout into error results", async () => {
    const model = new ScriptedModel([[call("a", "boom"), call("b", "slow"), toolCalls], [stop]]);
    const boom = tool({ name: "boom", effect: "read-only", run: async () => Promise.reject(new Error("disk says no")) });
    const slow = tool({ name: "slow", effect: "read-only", timeoutMs: 20, run: () => forever() });
    const h = harness({ model, tools: [boom, slow] });
    submit(h, "go");
    await h.engine.turns.whenIdle();
    expect(h.store.history(h.sessionId)[2]?.content).toEqual([
      { type: "tool-result", callId: "a", output: wrapUntrusted("disk says no"), isError: true },
      { type: "tool-result", callId: "b", output: wrapUntrusted("Tool timed out after 20ms. It may have partly run."), isError: true },
    ]);
  });

  it("caps concurrent process tools", async () => {
    let running = 0;
    let peak = 0;
    const proc = (name: string) =>
      tool({
        name,
        effect: "read-only",
        usesProcess: true,
        run: async () => {
          running += 1;
          peak = Math.max(peak, running);
          await new Promise((resolve) => setTimeout(resolve, 10));
          running -= 1;
          return { output: name };
        },
      });
    const model = new ScriptedModel([[call("1", "p1"), call("2", "p2"), call("3", "p3"), toolCalls], [stop]]);
    const h = harness({ model, tools: [proc("p1"), proc("p2"), proc("p3")], limits: { maxToolProcesses: 2 } });
    submit(h, "go");
    await h.engine.turns.whenIdle();
    expect(peak).toBe(2);
  });
});

describe("recovery ladder", () => {
  it("retries a retryable error that produced nothing, with 1s, 2s, 4s backoff", async () => {
    const delays: number[] = [];
    const model = new ScriptedModel([[providerError("server", true)], [providerError("network", true)], [providerError("server", true)], [text("finally"), stop]]);
    const h = harness({ model, delay: async (ms) => void delays.push(ms) });
    const seen = collect(h);
    const id = submit(h, "go");
    await h.engine.turns.whenIdle();
    expect(turnOf(h, id).state).toBe("completed");
    expect(delays).toEqual([1000, 2000, 4000]);
    expect(seen.filter((event) => event.type === "turn.notice").map((event) => event.data)).toMatchObject([
      { kind: "provider_error_retry", attempt: 1, maxRetries: 3, delayMs: 1000 },
      { kind: "provider_error_retry", attempt: 2 },
      { kind: "provider_error_retry", attempt: 3 },
    ]);
  });

  it("gives up after 3 retries", async () => {
    const model = new ScriptedModel([[providerError("server", true)], [providerError("server", true)], [providerError("server", true)], [providerError("server", true)]]);
    const h = harness({ model });
    const id = submit(h, "go");
    await h.engine.turns.whenIdle();
    expect(turnOf(h, id)).toMatchObject({ state: "failed", error: "server failure" });
    expect(model.requests).toHaveLength(4);
  });

  it("never retries after output reached the client, and keeps the partial text once", async () => {
    const model = new ScriptedModel([[text("half an ans"), providerError("server", true)]]);
    const h = harness({ model });
    const id = submit(h, "go");
    await h.engine.turns.whenIdle();
    expect(turnOf(h, id)).toMatchObject({ state: "failed", error: "server failure" });
    expect(model.requests).toHaveLength(1);
    expect(h.store.history(h.sessionId)[1]).toEqual({ role: "assistant", content: [{ type: "text", text: "half an ans" }] });
  });

  it("never retries auth errors", async () => {
    const model = new ScriptedModel([[providerError("auth", true)]]);
    const h = harness({ model });
    const id = submit(h, "go");
    await h.engine.turns.whenIdle();
    expect(turnOf(h, id).state).toBe("failed");
    expect(model.requests).toHaveLength(1);
  });

  it("classifies a thrown ProviderFailure and a thrown socket error", async () => {
    const model = new ScriptedModel([
      // eslint-disable-next-line require-yield
      async function* () {
        throw new ProviderFailure({ class: "rate_limit", retryable: true, message: "429" });
      },
      // eslint-disable-next-line require-yield
      async function* () {
        throw Object.assign(new TypeError("terminated"), { cause: Object.assign(new Error("other side closed"), { code: "UND_ERR_SOCKET" }) });
      },
      [text("ok"), stop],
    ]);
    const h = harness({ model });
    const id = submit(h, "go");
    await h.engine.turns.whenIdle();
    expect(turnOf(h, id).state).toBe("completed");
    expect(model.requests).toHaveLength(3);
  });

  it("times out a silent provider (first token) and retries; times out a stalled stream after output and fails", async () => {
    const hang = async function* (_request: unknown, signal: AbortSignal): AsyncGenerator<ModelEvent> {
      await untilAborted(signal);
    };
    const stall = async function* (_request: unknown, signal: AbortSignal): AsyncGenerator<ModelEvent> {
      yield text("partial");
      await untilAborted(signal);
    };
    const model = new ScriptedModel([hang, [text("ok"), stop]]);
    const h = harness({ model, timeouts: { firstTokenMs: 20, idleMs: 20 } });
    const first = submit(h, "go");
    await h.engine.turns.whenIdle();
    expect(turnOf(h, first).state).toBe("completed");

    const stalled = new ScriptedModel([stall]);
    const h2 = harness({ model: stalled, timeouts: { firstTokenMs: 20, idleMs: 20 } });
    const second = submit(h2, "go");
    await h2.engine.turns.whenIdle();
    expect(turnOf(h2, second)).toMatchObject({ state: "failed", error: "No data from the model for 20ms" });
  });

  it("treats a stream that closes without a finish event as a dropped connection", async () => {
    const model = new ScriptedModel([[], [text("ok"), stop]]);
    const h = harness({ model });
    const id = submit(h, "go");
    await h.engine.turns.whenIdle();
    expect(turnOf(h, id).state).toBe("completed");
    expect(model.requests).toHaveLength(2);
  });

  it("nudges after a max-tokens cut-off up to 3 times, then fails", async () => {
    const ok = new ScriptedModel([[text("a"), maxTokens], [maxTokens], [text("done"), stop]]);
    const h = harness({ model: ok });
    const id = submit(h, "go");
    await h.engine.turns.whenIdle();
    expect(turnOf(h, id)).toMatchObject({ state: "completed", step: 3 });
    expect(h.store.history(h.sessionId).map((m) => m.content[0])).toEqual([
      { type: "text", text: "go" },
      { type: "text", text: "a" },
      { type: "text", text: MAX_TOKENS_RECOVERY_NUDGE },
      { type: "text", text: MAX_TOKENS_RECOVERY_NUDGE },
      { type: "text", text: "done" },
    ]);

    const never = new ScriptedModel([[maxTokens], [maxTokens], [maxTokens], [maxTokens]]);
    const h2 = harness({ model: never });
    const failed = submit(h2, "go");
    await h2.engine.turns.whenIdle();
    expect(turnOf(h2, failed)).toMatchObject({ state: "failed", error: MAX_TOKENS_INCOMPLETE_TURN_MESSAGE });
  });

  it("fails a context overflow without a compactor, and compacts once then retries with one", async () => {
    const h = harness({ model: new ScriptedModel([[providerError("context_window_exceeded", false)]]) });
    const id = submit(h, "go");
    await h.engine.turns.whenIdle();
    expect(turnOf(h, id)).toMatchObject({ state: "failed", error: `${CONTEXT_WINDOW_OVERFLOW_NO_RECOVERY_MESSAGE} (provider reported: context_window_exceeded failure)` });

    let compactions = 0;
    const model = new ScriptedModel([[providerError("context_window_exceeded", false)], [text("fits now"), stop]]);
    const h2 = harness({ model, compact: async () => ++compactions > 0 });
    const second = submit(h2, "go");
    await h2.engine.turns.whenIdle();
    expect(turnOf(h2, second).state).toBe("completed");
    expect(compactions).toBe(1);
  });
});

describe("abort", () => {
  it("mid-stream: keeps the partial text, saves the <turn_aborted> marker before the event, ends interrupted", async () => {
    const model = new ScriptedModel([
      async function* (_request, signal) {
        yield text("thinking about it");
        await untilAborted(signal);
      },
    ]);
    const h = harness({ model });
    let markerSavedFirst = false;
    h.engine.events.subscribe((event) => {
      if (event.type === "turn.state" && typeof event.data === "object" && event.data !== null && "to" in event.data && event.data.to === "interrupted") {
        markerSavedFirst = JSON.stringify(h.store.history(h.sessionId)).includes("<turn_aborted>");
      }
    });
    const id = submit(h, "go");
    await until(() => h.store.getTurn(id)?.state === "calling_model", "calling_model");
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(h.engine.turns.abort(id).ok).toBe(true);
    await h.engine.turns.whenIdle();
    expect(turnOf(h, id)).toMatchObject({ state: "interrupted", error: "Aborted by user" });
    expect(markerSavedFirst).toBe(true);
    expect(h.store.history(h.sessionId).slice(1)).toEqual([
      { role: "assistant", content: [{ type: "text", text: "thinking about it" }] },
      { role: "user", content: [{ type: "text", text: `<turn_aborted>\n${TURN_ABORTED_GUIDANCE}\n</turn_aborted>` }] },
    ]);
  });

  it("mid-tool: a call that ignores cancellation gets an aborted result; one that stops in the grace window keeps its result", async () => {
    const model = new ScriptedModel([[call("a", "stubborn"), call("b", "polite"), toolCalls]]);
    const stubborn = tool({ name: "stubborn", effect: "read-only", run: () => forever() });
    const polite = tool({
      name: "polite",
      effect: "read-only",
      run: async (_args, context) => {
        await untilAborted(context.signal);
        return { output: "stopped cleanly" };
      },
    });
    const h = harness({ model, tools: [stubborn, polite] });
    const id = submit(h, "go");
    await until(() => h.store.toolCallsForTurn(id).filter((c) => c.status === "running").length === 2, "both calls running");
    h.engine.turns.abort(id);
    await h.engine.turns.whenIdle();
    expect(turnOf(h, id).state).toBe("interrupted");
    const results = h.store.history(h.sessionId)[2]?.content;
    expect(results).toEqual([
      { type: "tool-result", callId: "a", output: expect.stringMatching(/^aborted by user after \d+\.\ds$/), isError: true },
      { type: "tool-result", callId: "b", output: wrapUntrusted("stopped cleanly"), isError: false },
    ]);
    expect(h.store.toolCallsForTurn(id).map((c) => c.status)).toEqual(["aborted", "completed"]);
  });

  it("while queued: ends interrupted without running, and the next turn in the session runs", async () => {
    const model = new ScriptedModel([
      async function* (_request, signal) {
        yield text("one");
        await untilAborted(signal);
      },
      [text("three"), stop],
    ]);
    const h = harness({ model });
    const one = submit(h, "one");
    const two = submit(h, "two");
    const three = submit(h, "three");
    expect(h.engine.turns.abort(two)).toMatchObject({ ok: true, value: { state: "interrupted" } });
    await until(() => h.store.getTurn(one)?.state === "calling_model", "turn one");
    h.engine.turns.abort(one);
    await h.engine.turns.whenIdle();
    expect([one, two, three].map((id) => turnOf(h, id).state)).toEqual(["interrupted", "interrupted", "completed"]);
    expect(model.requests).toHaveLength(2);
  });

  it("refuses to abort a finished turn", async () => {
    const h = harness({ model: new ScriptedModel([[stop]]) });
    const id = submit(h, "go");
    await h.engine.turns.whenIdle();
    expect(h.engine.turns.abort(id)).toMatchObject({ ok: false, error: { kind: "conflict" } });
  });
});

describe("approvals", () => {
  it("waits for the user, runs on allow, and each approval id works once", async () => {
    const dir = tempDir();
    const log = join(dir, "log");
    const model = new ScriptedModel([[call("c", "write"), toolCalls], [text("done"), stop]]);
    const h = harness({ model, tools: [appendTool("write", log)], policy: { decide: ({ effect }) => (effect === "side-effect" ? "ask" : "allow") } });
    const seen = collect(h);
    const id = submit(h, "go");
    await until(() => h.store.getTurn(id)?.state === "awaiting_user", "awaiting_user");
    await h.engine.turns.whenIdle();
    const waiting = turnOf(h, id);
    expect(waiting.pendingApprovals).toEqual([{ id: expect.stringMatching(/^apr_[0-9a-f]{32}$/), toolCallId: expect.any(String), toolName: "write", args: {} }]);
    expect(h.engine.getSession(h.sessionId)).toMatchObject({ ok: true, value: { status: "awaiting_user" } });
    const approvalId = ApprovalId.parse(waiting.pendingApprovals[0]?.id);
    expect(seen.find((event) => event.type === "turn.approval_requested")?.data).toMatchObject({ approvalId, name: "write" });
    expect(lines(log)).toEqual([]);

    expect(h.engine.turns.answer(approvalId, "allow").ok).toBe(true);
    expect(h.engine.turns.answer(approvalId, "allow")).toMatchObject({ ok: false, error: { kind: "not_found" } });
    await h.engine.turns.whenIdle();
    expect(turnOf(h, id).state).toBe("completed");
    expect(lines(log)).toHaveLength(1);
  });

  it("on deny, the call never runs and the model sees the denial", async () => {
    const dir = tempDir();
    const log = join(dir, "log");
    const model = new ScriptedModel([[call("c", "write"), toolCalls], [stop]]);
    const h = harness({ model, tools: [appendTool("write", log)], policy: { decide: () => "ask" } });
    const id = submit(h, "go");
    await until(() => h.store.getTurn(id)?.state === "awaiting_user", "awaiting_user");
    const approval = turnOf(h, id).pendingApprovals[0];
    h.engine.turns.answer(ApprovalId.parse(approval?.id), "deny");
    await h.engine.turns.whenIdle();
    expect(lines(log)).toEqual([]);
    expect(model.requests[1]?.messages.at(-1)).toEqual({ role: "user", content: [{ type: "tool-result", callId: "c", output: "The user denied this tool call.", isError: true }] });
  });

  it("a policy deny never runs the call", async () => {
    const dir = tempDir();
    const log = join(dir, "log");
    const model = new ScriptedModel([[call("c", "write"), toolCalls], [stop]]);
    const h = harness({ model, tools: [appendTool("write", log)], policy: { decide: () => "deny" } });
    submit(h, "go");
    await h.engine.turns.whenIdle();
    expect(lines(log)).toEqual([]);
    expect(model.requests[1]?.messages.at(-1)?.content).toEqual([{ type: "tool-result", callId: "c", output: "Denied by policy.", isError: true }]);
  });

  it("aborting while awaiting approval closes the step with aborted results", async () => {
    const model = new ScriptedModel([[call("c", "write"), toolCalls]]);
    const h = harness({ model, tools: [appendTool("write", join(tempDir(), "log"))], policy: { decide: () => "ask" } });
    const id = submit(h, "go");
    await until(() => h.store.getTurn(id)?.state === "awaiting_user", "awaiting_user");
    await h.engine.turns.whenIdle();
    const approval = ApprovalId.parse(turnOf(h, id).pendingApprovals[0]?.id);
    expect(h.engine.turns.abort(id)).toMatchObject({ ok: true, value: { state: "interrupted", pendingApprovals: [] } });
    expect(h.engine.turns.answer(approval, "allow")).toMatchObject({ ok: false, error: { kind: "not_found" } });
    expect(h.store.history(h.sessionId).slice(2).map((m) => m.content[0])).toEqual([
      { type: "tool-result", callId: "c", output: "aborted by user before it ran", isError: true },
      { type: "text", text: `<turn_aborted>\n${TURN_ABORTED_GUIDANCE}\n</turn_aborted>` },
    ]);
  });
});

describe("scheduling and bounds", () => {
  it("runs one turn per session at a time, in order, and later turns see earlier history", async () => {
    const model = new ScriptedModel([[text("first answer"), stop], [text("second answer"), stop]]);
    const h = harness({ model });
    const one = submit(h, "first");
    const two = submit(h, "second");
    expect(turnOf(h, two).state).toBe("queued");
    await h.engine.turns.whenIdle();
    expect([turnOf(h, one).state, turnOf(h, two).state]).toEqual(["completed", "completed"]);
    expect(model.requests[1]?.messages.map((m) => m.content[0])).toEqual([
      { type: "text", text: "first" },
      { type: "text", text: "first answer" },
      { type: "text", text: "second" },
    ]);
  });

  it("rejects turns beyond the per-session queue limit", () => {
    const h = harness({ model: new ScriptedModel([async function* (_r, signal) { await untilAborted(signal); }]), limits: { maxQueuedTurnsPerSession: 2 } });
    submit(h, "a");
    submit(h, "b");
    expect(h.engine.turns.submit(h.sessionId, { prompt: "c" })).toMatchObject({ ok: false, error: { kind: "busy" } });
    void h.engine.close();
  });

  it("limits how many sessions run at once", async () => {
    let release = () => {};
    const model = new ScriptedModel([
      async function* () {
        await new Promise<void>((resolve) => (release = resolve));
        yield text("a");
        yield stop;
      },
      [text("b"), stop],
    ]);
    const h = harness({ model, limits: { maxConcurrentSessions: 1 } });
    const other = h.engine.createSession({});
    if (!other.ok) throw new Error("session");
    const a = submit(h, "a");
    const b = h.engine.turns.submit(other.value.id, { prompt: "b" });
    if (!b.ok) throw new Error(b.error.message);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(turnOf(h, b.value.id).state).toBe("queued");
    release();
    await h.engine.turns.whenIdle();
    expect([turnOf(h, a).state, turnOf(h, b.value.id).state]).toEqual(["completed", "completed"]);
  });

  it("fails a turn that exceeds the step limit", async () => {
    const loop = Array.from({ length: 5 }, (_, i): readonly ModelEvent[] => [call(`c${i}`, "read"), toolCalls]);
    const h = harness({ model: new ScriptedModel(loop), tools: [tool({ name: "read", effect: "read-only", run: async () => ({ output: "x" }) })], limits: { maxSteps: 3 } });
    const id = submit(h, "go");
    await h.engine.turns.whenIdle();
    expect(turnOf(h, id)).toMatchObject({ state: "failed", error: "The turn reached its limit of 3 model calls" });
  });
});

describe("supervised review", () => {
  it("sends a turn that edited files to awaiting_review until the review is completed", async () => {
    const edit = tool({ name: "edit", effect: "side-effect", run: async () => ({ output: "edited", editedFiles: ["src/a.ts"] }) });
    const h = harness({ model: new ScriptedModel([[call("e", "edit"), toolCalls], [text("done"), stop]]), tools: [edit], mode: "supervised" });
    const id = submit(h, "go");
    await h.engine.turns.whenIdle();
    expect(turnOf(h, id).state).toBe("awaiting_review");
    expect(h.engine.getSession(h.sessionId)).toMatchObject({ ok: true, value: { status: "awaiting_review" } });
    expect(await h.engine.turns.reviewTurn(id, { decision: "approve" })).toMatchObject({ ok: true, value: { state: "completed" } });
    expect(h.store.toolCallsForTurn(id)[0]?.editedFiles).toEqual(["src/a.ts"]);
  });
});

describe("recovery in-process", () => {
  it("interrupts a turn whose side-effect call was running, and resume never re-runs it", async () => {
    const dir = tempDir();
    const path = join(dir, "core.db");
    const log = join(dir, "log");
    // First process: the tool starts and never finishes; close() stands in for the crash.
    const first = harness({ path, model: new ScriptedModel([[call("w", "write"), toolCalls]]), tools: [appendTool("write", log, forever)] });
    const id = submit(first, "go");
    await until(() => first.store.toolCallsForTurn(id)[0]?.status === "running", "write to start");
    await first.engine.close();
    first.db.close();

    const model = new ScriptedModel([[text("I'll check whether the write happened."), stop]]);
    const second = harness({ path, sessionId: first.sessionId, model, tools: [appendTool("write", log)] });
    expect(second.engine.turns.recover()).toEqual({ resumed: [], interrupted: [id] });
    expect(turnOf(second, id)).toMatchObject({ state: "interrupted", error: expect.stringContaining("write may have partly run") });
    expect(second.engine.turns.resume(id).ok).toBe(true);
    await second.engine.turns.whenIdle();
    expect(turnOf(second, id).state).toBe("completed");
    expect(lines(log)).toHaveLength(1);
    expect(model.requests[0]?.messages.at(-1)).toEqual({ role: "user", content: [{ type: "tool-result", callId: "w", output: CRASH_REPAIR_CONTENT, isError: true }] });
    second.db.close();
  });

  it("a pending approval survives a restart and can be answered by the next process", async () => {
    const dir = tempDir();
    const path = join(dir, "core.db");
    const log = join(dir, "log");
    const first = harness({ path, model: new ScriptedModel([[call("w", "write"), toolCalls]]), tools: [appendTool("write", log)], policy: { decide: () => "ask" } });
    const id = submit(first, "go");
    await until(() => first.store.getTurn(id)?.state === "awaiting_user", "awaiting_user");
    await first.engine.close();
    const approval = ApprovalId.parse(turnOf(first, id).pendingApprovals[0]?.id);
    first.db.close();

    const model = new ScriptedModel([[text("written"), stop]]);
    const second = harness({ path, sessionId: first.sessionId, model, tools: [appendTool("write", log)] });
    expect(second.engine.turns.recover()).toEqual({ resumed: [], interrupted: [] });
    expect(turnOf(second, id).state).toBe("awaiting_user");
    expect(second.engine.turns.answer(approval, "allow").ok).toBe(true);
    await second.engine.turns.whenIdle();
    expect(turnOf(second, id).state).toBe("completed");
    expect(lines(log)).toHaveLength(1);
    second.db.close();
  });

  it("a turn can't be resumed once a later turn in its session has started", async () => {
    const model = new ScriptedModel([
      async function* (_r, signal) {
        yield text("x");
        await untilAborted(signal);
      },
      [stop],
    ]);
    const h = harness({ model });
    const one = submit(h, "one");
    await until(() => h.store.getTurn(one)?.state === "calling_model", "calling");
    h.engine.turns.abort(one);
    await h.engine.turns.whenIdle();
    submit(h, "two");
    await h.engine.turns.whenIdle();
    expect(h.engine.turns.resume(one)).toMatchObject({ ok: false, error: { kind: "conflict", message: "A later turn in this session has already started, so this one can't be resumed" } });
  });
});

describe("storage failures", () => {
  it("a full database stops the turn before any side effect, reports it, and the turn recovers once space is back", async () => {
    const dir = tempDir();
    const log = join(dir, "log");
    const big = "x".repeat(256 * 1024);
    let h: Harness | undefined;
    const model = new ScriptedModel([
      async function* () {
        // The disk fills while the model streams; the assistant message can't be saved.
        const pages = h?.db.pragma("page_count", { simple: true });
        h?.db.pragma(`max_page_count = ${String(pages)}`);
        yield call("w", "write", { big });
        yield toolCalls;
      },
      [call("w", "write", { big: "small" }), toolCalls],
      [text("done"), stop],
    ]);
    h = harness({ path: join(dir, "core.db"), model, tools: [appendTool("write", log)] });
    const seen = collect(h);
    const id = submit(h, "go");
    await h.engine.turns.whenIdle();
    expect(lines(log)).toEqual([]);
    expect(seen.find((event) => event.type === "runtime.store_failure")?.data).toMatchObject({ turnId: id, kind: "full", code: "SQLITE_FULL" });
    expect(h.store.getTurn(id)?.state).toBe("calling_model");

    h.db.pragma("max_page_count = 1073741823");
    expect(h.engine.turns.recover()).toEqual({ resumed: [id], interrupted: [] });
    await h.engine.turns.whenIdle();
    expect(turnOf(h, id).state).toBe("completed");
    expect(lines(log)).toHaveLength(1);
    h.db.close();
  });

  it("if the write-ahead 'running' mark can't be saved, the tool doesn't run", async () => {
    const dir = tempDir();
    const log = join(dir, "log");
    const h = harness({});
    const failing: TurnStore = {
      ...h.store,
      updateToolCall(id, patch) {
        if (patch.status === "running") throw new StoreError({ kind: "full", code: "SQLITE_FULL", message: "database or disk is full", cause: undefined });
        h.store.updateToolCall(id, patch);
      },
    };
    const engine = new Engine({ sessions: createSessionStore(h.db), turns: failing, model: new ScriptedModel([[call("w", "write"), toolCalls]]), tools: [appendTool("write", log)] });
    const id = engine.turns.submit(h.sessionId, { prompt: "go" });
    if (!id.ok) throw new Error(id.error.message);
    await engine.turns.whenIdle();
    expect(lines(log)).toEqual([]);
    expect(h.store.toolCallsForTurn(id.value.id)[0]?.status).toBe("pending");
  });
});

describe("review follow-ups", () => {
  /** Turn 1's side-effect call is running and turn 2 is queued behind it when the first process stops. */
  async function crashWithQueuedFollowUp(dir: string) {
    const path = join(dir, "core.db");
    const log = join(dir, "log");
    const first = harness({ path, model: new ScriptedModel([[call("w", "write"), toolCalls]]), tools: [appendTool("write", log, forever)] });
    const one = submit(first, "one");
    const two = submit(first, "two");
    await until(() => first.store.toolCallsForTurn(one)[0]?.status === "running", "write to start");
    await first.engine.close();
    first.db.close();
    return { path, log, sessionId: first.sessionId, one, two };
  }

  it("a crash-interrupted turn holds its session: the queued follow-up waits until the user resumes", async () => {
    const { path, log, sessionId, one, two } = await crashWithQueuedFollowUp(tempDir());
    const model = new ScriptedModel([[text("checked the write"), stop], [text("second"), stop]]);
    const h = harness({ path, sessionId, model, tools: [appendTool("write", log)] });
    expect(h.engine.turns.recover().interrupted).toEqual([one]);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(turnOf(h, two).state).toBe("queued");
    expect(model.requests).toHaveLength(0);
    expect(h.engine.getSession(sessionId)).toMatchObject({ ok: true, value: { status: "interrupted" } });

    expect(h.engine.turns.resume(one).ok).toBe(true);
    await h.engine.turns.whenIdle();
    expect([turnOf(h, one).state, turnOf(h, two).state]).toEqual(["completed", "completed"]);
    expect(lines(log)).toHaveLength(1);
    // Turn 2 ran after turn 1 finished, on top of the reviewed result.
    expect(model.requests[1]?.messages.map((m) => m.content[0]?.type)).toEqual(["text", "tool-call", "tool-result", "text", "text"]);
    h.db.close();
  });

  it("aborting a crash-interrupted turn dismisses it: history is paired and the follow-up runs", async () => {
    const { path, log, sessionId, one, two } = await crashWithQueuedFollowUp(tempDir());
    const model = new ScriptedModel([[text("second"), stop]]);
    const h = harness({ path, sessionId, model, tools: [appendTool("write", log)] });
    h.engine.turns.recover();
    expect(h.engine.turns.abort(one)).toMatchObject({ ok: true, value: { state: "interrupted" } });
    await h.engine.turns.whenIdle();
    expect(turnOf(h, two).state).toBe("completed");
    expect(lines(log)).toHaveLength(1);
    const history = h.store.history(sessionId);
    expect(history[2]).toEqual({ role: "user", content: [{ type: "tool-result", callId: "w", output: CRASH_REPAIR_CONTENT, isError: true }] });
    expect(h.engine.turns.resume(one)).toMatchObject({ ok: false, error: { kind: "conflict" } });
    h.db.close();
  });

  it("a full disk while saving a tool result: the side effect is never re-run, and the turn waits for the user", async () => {
    const dir = tempDir();
    const log = join(dir, "log");
    let h: Harness | undefined;
    const filling = tool({
      name: "write",
      effect: "side-effect",
      run: async () => {
        appendFileSync(log, "wrote\n");
        const pages = h?.db.pragma("page_count", { simple: true });
        h?.db.pragma(`max_page_count = ${String(pages)}`);
        return { output: "y".repeat(256 * 1024) };
      },
    });
    h = harness({ path: join(dir, "core.db"), model: new ScriptedModel([[call("w", "write"), toolCalls], [text("done"), stop]]), tools: [filling] });
    const seen = collect(h);
    const id = submit(h, "go");
    await h.engine.turns.whenIdle();
    expect(seen.some((event) => event.type === "runtime.store_failure")).toBe(true);
    expect(h.store.toolCallsForTurn(id)[0]?.status).toBe("running");

    h.db.pragma("max_page_count = 1073741823");
    expect(h.engine.turns.recover()).toEqual({ resumed: [], interrupted: [id] });
    expect(lines(log)).toHaveLength(1);
    h.engine.turns.resume(id);
    await h.engine.turns.whenIdle();
    expect(turnOf(h, id).state).toBe("completed");
    expect(lines(log)).toHaveLength(1);
    h.db.close();
  });

  it("a user abort of a turn stalled after its side effect ran says it may have run", async () => {
    const dir = tempDir();
    const log = join(dir, "log");
    let h: Harness | undefined;
    const filling = tool({
      name: "write",
      effect: "side-effect",
      run: async () => {
        appendFileSync(log, "wrote\n");
        h?.db.pragma(`max_page_count = ${String(h.db.pragma("page_count", { simple: true }))}`);
        return { output: "y".repeat(256 * 1024) };
      },
    });
    h = harness({ path: join(dir, "core.db"), model: new ScriptedModel([[call("w", "write"), toolCalls]]), tools: [filling] });
    const id = submit(h, "go");
    await h.engine.turns.whenIdle();
    h.db.pragma("max_page_count = 1073741823");
    expect(h.engine.turns.abort(id)).toMatchObject({ ok: true, value: { state: "interrupted" } });
    const saved = h.store.toolCallsForTurn(id)[0];
    expect([saved?.status, saved?.output]).toEqual(["interrupted", CUT_OFF_CONTENT]);
    h.db.close();
  });

  it("retries a stalled turn on its own once storage works again", async () => {
    const dir = tempDir();
    let h: Harness | undefined;
    const big = "x".repeat(256 * 1024);
    const model = new ScriptedModel([
      async function* () {
        h?.db.pragma(`max_page_count = ${String(h.db.pragma("page_count", { simple: true }))}`);
        yield text(big);
        yield stop;
      },
      [text("done"), stop],
    ]);
    h = harness({ path: join(dir, "core.db"), model, stallRetryMs: 20 });
    const id = submit(h, "go");
    await h.engine.turns.whenIdle();
    expect(h.store.getTurn(id)?.state).toBe("calling_model");
    h.db.pragma("max_page_count = 1073741823");
    await until(() => h?.store.getTurn(id)?.state === "completed", "automatic recovery");
    h.db.close();
  });

  it("the process cap holds even when tools time out and ignore cancellation", async () => {
    let running = 0;
    let peak = 0;
    const stubborn = (name: string) =>
      tool({
        name,
        effect: "read-only",
        usesProcess: true,
        timeoutMs: 20,
        run: async () => {
          running += 1;
          peak = Math.max(peak, running);
          await new Promise((resolve) => setTimeout(resolve, 80));
          running -= 1;
          return { output: name };
        },
      });
    const model = new ScriptedModel([[call("1", "p1"), call("2", "p2"), call("3", "p3"), toolCalls], [stop]]);
    const h = harness({ model, tools: [stubborn("p1"), stubborn("p2"), stubborn("p3")], limits: { maxToolProcesses: 1 } });
    submit(h, "go");
    await h.engine.turns.whenIdle();
    expect(peak).toBe(1);
  });

  it("a malformed tool call fails only its own turn; the session keeps working", async () => {
    const model = new ScriptedModel([[call("", "write"), toolCalls], [text("fine"), stop]]);
    const h = harness({ model });
    const bad = submit(h, "one");
    const good = submit(h, "two");
    await h.engine.turns.whenIdle();
    expect(turnOf(h, bad)).toMatchObject({ state: "failed", error: "The model sent a tool call without an id or a name" });
    expect(turnOf(h, good).state).toBe("completed");
  });

  it("a non-transient stream error after a tool call runs nothing", async () => {
    const log = join(tempDir(), "log");
    const model = new ScriptedModel([[call("w", "write"), providerError("auth", false)]]);
    const h = harness({ model, tools: [appendTool("write", log)] });
    const id = submit(h, "go");
    await h.engine.turns.whenIdle();
    expect(turnOf(h, id).state).toBe("failed");
    expect(lines(log)).toEqual([]);
  });

  it("aborting a turn that is waiting for a session slot ends it without running", async () => {
    const model = new ScriptedModel([
      async function* (_r, signal) {
        yield text("a");
        await untilAborted(signal);
      },
    ]);
    const h = harness({ model, limits: { maxConcurrentSessions: 1 } });
    const a = submit(h, "a");
    const other = h.engine.createSession({});
    if (!other.ok) throw new Error("session");
    const b = h.engine.turns.submit(other.value.id, { prompt: "b" });
    if (!b.ok) throw new Error(b.error.message);
    await until(() => h.store.getTurn(a)?.state === "calling_model", "a to run");
    expect(h.engine.turns.abort(b.value.id)).toMatchObject({ ok: true, value: { state: "interrupted" } });
    h.engine.turns.abort(a);
    await h.engine.turns.whenIdle();
    expect(model.requests).toHaveLength(1);
  });

  it("answering an approval before its turn is waiting is a conflict and keeps the approval", async () => {
    const dir = tempDir();
    const path = join(dir, "core.db");
    const first = harness({ path, model: new ScriptedModel([[call("w", "write"), toolCalls]]), tools: [appendTool("write", join(dir, "log"))], policy: { decide: () => "ask" } });
    const id = submit(first, "go");
    await until(() => first.store.getTurn(id)?.state === "awaiting_user", "awaiting_user");
    await first.engine.close();
    // Recreate the state a crash between the two commits leaves: approvals saved, turn still running_tools.
    first.store.transition({ turnId: id, from: "awaiting_user", to: "running_tools", at: new Date().toISOString() });
    const approval = ApprovalId.parse(turnOf(first, id).pendingApprovals[0]?.id);
    const second = harness({ path, sessionId: first.sessionId, model: new ScriptedModel([]) });
    expect(second.engine.turns.answer(approval, "allow")).toMatchObject({ ok: false, error: { kind: "conflict" } });
    expect(turnOf(second, id).pendingApprovals).toHaveLength(1);
    first.db.close();
    second.db.close();
  });
});

describe("second review follow-ups", () => {
  const storeFull = () => new StoreError({ kind: "full", code: "SQLITE_FULL", message: "database or disk is full", cause: undefined });

  /** A turn store whose transitions fail while `shouldFail` says so. */
  const flakyStore = (store: TurnStore, shouldFail: (input: Parameters<TurnStore["transition"]>[0]) => boolean): TurnStore => ({
    ...store,
    transition(input) {
      if (shouldFail(input)) throw storeFull();
      store.transition(input);
    },
  });

  it("keeps retrying when a retry fails again, including when recovery's own commit fails", async () => {
    const base = harness({});
    let failures = 3;
    const turns = flakyStore(base.store, (input) => input.from === "calling_model" && failures-- > 0);
    const model = new ScriptedModel([[text("lost"), stop], [text("saved"), stop]]);
    const engine = new Engine({ sessions: createSessionStore(base.db), turns, model, delay: async () => undefined, stallRetryMs: 10 });
    const seen: EventEnvelope[] = [];
    engine.events.subscribe((event) => seen.push(event));
    const id = engine.turns.submit(base.sessionId, { prompt: "go" });
    if (!id.ok) throw new Error(id.error.message);
    await until(() => base.store.getTurn(id.value.id)?.state === "completed", "the turn to complete after retries");
    expect(seen.filter((event) => event.type === "runtime.store_failure")).toHaveLength(3);
    expect(model.requests).toHaveLength(2);
    await engine.close();
  });

  it("backs off while storage keeps failing, so the model isn't called over and over", async () => {
    const base = harness({});
    const turns = flakyStore(base.store, (input) => input.to === "completed");
    const model = new ScriptedModel(Array.from({ length: 100 }, () => [text("x"), stop]));
    const engine = new Engine({ sessions: createSessionStore(base.db), turns, model, delay: async () => undefined, stallRetryMs: 10 });
    const id = engine.turns.submit(base.sessionId, { prompt: "go" });
    if (!id.ok) throw new Error(id.error.message);
    await new Promise((resolve) => setTimeout(resolve, 350));
    await engine.close();
    // Delays of 10, 20, 40, 80, 160 ms fit about six calls in 350 ms; without backoff it would be ~35.
    expect(model.requests.length).toBeLessThanOrEqual(7);
    expect(model.requests.length).toBeGreaterThanOrEqual(3);
  });

  it("a turn interrupted by a crash can be resumed after the user aborts the queued follow-up", async () => {
    const dir = tempDir();
    const path = join(dir, "core.db");
    const log = join(dir, "log");
    const first = harness({ path, model: new ScriptedModel([[call("w", "write"), toolCalls]]), tools: [appendTool("write", log, forever)] });
    const one = submit(first, "one");
    const two = submit(first, "two");
    await until(() => first.store.toolCallsForTurn(one)[0]?.status === "running", "write to start");
    await first.engine.close();
    first.db.close();
    const h = harness({ path, sessionId: first.sessionId, model: new ScriptedModel([[text("ok"), stop]]), tools: [appendTool("write", log)] });
    h.engine.turns.recover();
    expect(h.engine.turns.abort(two)).toMatchObject({ ok: true, value: { state: "interrupted" } });
    expect(h.engine.turns.resume(one).ok).toBe(true);
    await h.engine.turns.whenIdle();
    expect(turnOf(h, one).state).toBe("completed");
    h.db.close();
  });

  it("dismissing a crash-interrupted turn tells clients: tool call, notice, and session status events", async () => {
    const dir = tempDir();
    const path = join(dir, "core.db");
    const first = harness({ path, model: new ScriptedModel([[call("w", "write"), toolCalls]]), tools: [appendTool("write", join(dir, "log"), forever)] });
    const id = submit(first, "go");
    await until(() => first.store.toolCallsForTurn(id)[0]?.status === "running", "write to start");
    await first.engine.close();
    first.db.close();
    const h = harness({ path, sessionId: first.sessionId });
    h.engine.turns.recover();
    const seen = collect(h);
    h.engine.turns.abort(id);
    // The session stays "interrupted" (its latest turn still is), so no session.status event.
    expect(seen.map((event) => event.type)).toEqual(["turn.tool_call", "turn.notice"]);
    expect(seen[0]?.data).toMatchObject({ status: "interrupted", name: "write" });
    expect(seen[1]?.data).toMatchObject({ kind: "cut_off_dismissed" });
    h.db.close();
  });

  it("emits session.status only when the status changes", async () => {
    const h = harness({ model: new ScriptedModel([[text("a"), stop]]) });
    const seen = collect(h);
    submit(h, "go");
    await h.engine.turns.whenIdle();
    expect(seen.filter((event) => event.type === "session.status").map((event) => event.data)).toEqual([
      { sessionId: h.sessionId, status: "working" },
      { sessionId: h.sessionId, status: "completed" },
    ]);
  });

  it("an auth error flagged retryable after a tool call still runs nothing", async () => {
    const log = join(tempDir(), "log");
    const h = harness({ model: new ScriptedModel([[call("w", "write"), providerError("auth", true)]]), tools: [appendTool("write", log)] });
    const id = submit(h, "go");
    await h.engine.turns.whenIdle();
    expect(turnOf(h, id).state).toBe("failed");
    expect(lines(log)).toEqual([]);
  });

  it("a transient break after complete tool calls runs them and says so", async () => {
    const read = tool({ name: "read", effect: "read-only", run: async () => ({ output: "data" }) });
    const h = harness({ model: new ScriptedModel([[call("r", "read"), providerError("network", true)], [text("done"), stop]]), tools: [read] });
    const seen = collect(h);
    const id = submit(h, "go");
    await h.engine.turns.whenIdle();
    expect(turnOf(h, id).state).toBe("completed");
    expect(seen.find((event) => event.type === "turn.notice")?.data).toMatchObject({ kind: "partial_stream" });
  });

  it("an abort fired synchronously from an event listener ends the turn interrupted, not failed", async () => {
    const h = harness({ model: new ScriptedModel([[text("a"), text("b"), stop]]) });
    let id: TurnId | undefined;
    h.engine.events.subscribe((event) => {
      if (event.type === "turn.delta" && id) h.engine.turns.abort(id);
    });
    id = submit(h, "go");
    await h.engine.turns.whenIdle();
    expect(turnOf(h, id)).toMatchObject({ state: "interrupted", error: "Aborted by user" });
  });

  it("an abort during compaction reaches the compactor and ends the turn interrupted", async () => {
    let compactorSawAbort = false;
    const h = harness({
      model: new ScriptedModel([[providerError("context_window_exceeded", false)]]),
      compact: async (_sessionId, signal) => {
        await untilAborted(signal);
        compactorSawAbort = true;
        return true;
      },
    });
    const id = submit(h, "go");
    await until(() => h.store.getTurn(id)?.state === "calling_model", "calling_model");
    await new Promise((resolve) => setTimeout(resolve, 10));
    h.engine.turns.abort(id);
    await h.engine.turns.whenIdle();
    expect(compactorSawAbort).toBe(true);
    expect(turnOf(h, id).state).toBe("interrupted");
  });

  it("a bug while scheduling is reported as runtime.error with no stack", async () => {
    const base = harness({});
    const now = new Date().toISOString();
    const turnId = TurnIdSchema.parse("trn_00000000000000000000000001");
    base.store.insertTurn({ id: turnId, sessionId: base.sessionId, ordinal: 1, state: "queued", prompt: "left over", operationKey: null, requestFingerprint: "f", step: 0, error: null, agent: "build", model: null, effort: null, attachments: [], createdAt: now, updatedAt: now, endedAt: null });
    let boom = false;
    const turns: TurnStore = {
      ...base.store,
      listTurns(sessionId) {
        if (boom) throw new TypeError("scheduler bug");
        return base.store.listTurns(sessionId);
      },
    };
    const engine = new Engine({ sessions: createSessionStore(base.db), turns, model: new ScriptedModel([]) });
    const seen: EventEnvelope[] = [];
    engine.events.subscribe((event) => seen.push(event));
    boom = true;
    expect(engine.turns.recover()).toEqual({ resumed: [turnId], interrupted: [] });
    expect(seen.find((event) => event.type === "runtime.error")?.data).toEqual({ turnId: null, message: "TypeError: scheduler bug" });
  });
});

describe("shutdown", () => {
  it("close() leaves running turns for recovery instead of marking them interrupted", async () => {
    const dir = tempDir();
    const h = harness({
      path: join(dir, "core.db"),
      model: new ScriptedModel([
        async function* (_r, signal) {
          await untilAborted(signal);
        },
      ]),
    });
    const id = submit(h, "go");
    await until(() => h.store.getTurn(id)?.state === "calling_model", "calling");
    await h.engine.close();
    expect(h.store.getTurn(id)?.state).toBe("calling_model");
    expect(h.engine.turns.submit(h.sessionId, { prompt: "more" })).toMatchObject({ ok: false, error: { kind: "unavailable" } });
    h.db.close();
  });
});
