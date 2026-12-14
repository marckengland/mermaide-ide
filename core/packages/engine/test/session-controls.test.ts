// Task 3.2: steering and queueing while a turn runs (R2.9), references and images (R2.6),
// agent, model, and effort per turn (R2.10, R9.3), thinking, and session titles, pins, search,
// and export (R2.11). Everything runs against a real SQLite database and a scripted model.
import type { EventEnvelope, TurnId } from "@mermaide/protocol";
import { wrapUntrusted } from "@mermaide/policy";
import { describe, expect, it } from "vitest";
import { cleanTitle, ftsQuery, titleFromPrompt, unmark, type ModelEvent } from "../src/index.ts";
import { call, harness, ScriptedModel, stop, text, tool, toolCalls, type Harness } from "./support/scripted.ts";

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

const until = async (check: () => boolean, what: string): Promise<void> => {
  for (let i = 0; i < 400; i++) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`timed out waiting for ${what}`);
};

/** A deferred: a promise and the function that resolves it. */
function gate(): { readonly wait: Promise<void>; readonly open: () => void } {
  let open = () => undefined as void;
  const wait = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { wait, open };
}

/** A model step that streams `events` only after `hold` resolves. */
const heldStep =
  (hold: Promise<void>, events: readonly ModelEvent[]) =>
  async function* (): AsyncGenerator<ModelEvent> {
    await hold;
    for (const event of events) yield event;
  };

const steerEvents = (seen: readonly EventEnvelope[]) => seen.filter((event) => event.type === "turn.steer").map((event) => event.data);

describe("steering a running turn (R2.9)", () => {
  it("injects the message at the next tool boundary, right after the tool results", async () => {
    const running = gate();
    const release = gate();
    const read = tool({
      name: "read",
      effect: "read-only",
      run: async () => {
        running.open();
        await release.wait;
        return { output: "file contents" };
      },
    });
    const model = new ScriptedModel([[text("Reading."), call("c1", "read"), toolCalls], [text("Done, with tests."), stop]]);
    const h = harness({ model, tools: [read] });
    const seen = collect(h);
    const id = submit(h, "Fix the parser");
    await running.wait;

    const steered = h.engine.turns.steer(h.sessionId, { prompt: "Also add a test" });
    expect(steered).toMatchObject({ ok: true, value: { turnId: id, status: "pending", step: null, text: "Also add a test" } });
    if (!steered.ok) return;
    // Nothing reaches the model while the tool is still running.
    expect(model.requests).toHaveLength(1);
    release.open();
    await h.engine.turns.whenIdle();

    expect(turnOf(h, id)).toMatchObject({ state: "completed", step: 2, steers: [{ id: steered.value.id, status: "injected", step: 2 }] });
    expect(model.requests[1]?.messages.at(-1)).toEqual({
      role: "user",
      content: [
        { type: "tool-result", callId: "c1", output: wrapUntrusted("file contents"), isError: false },
        { type: "text", text: "Also add a test", steerId: steered.value.id },
      ],
    });
    expect(steerEvents(seen)).toEqual([
      { sessionId: h.sessionId, turnId: id, steerId: steered.value.id, text: "Also add a test", status: "pending", step: null },
      { sessionId: h.sessionId, turnId: id, steerId: steered.value.id, text: "Also add a test", status: "injected", step: 2 },
    ]);
    expect(h.store.transitions(id).map((transition) => transition.reason)).toContain("steered");
  });

  it("keeps the turn going when the model answers before the next tool boundary", async () => {
    const hold = gate();
    const model = new ScriptedModel([heldStep(hold.wait, [text("Here's the plan."), stop]), [text("Updated plan, with the database."), stop]]);
    const h = harness({ model });
    const id = submit(h, "Plan the migration");
    await until(() => h.store.getTurn(id)?.state === "calling_model", "the model call");
    const steered = h.engine.turns.steer(h.sessionId, { prompt: "Include the database" });
    expect(steered.ok).toBe(true);
    hold.open();
    await h.engine.turns.whenIdle();

    expect(turnOf(h, id)).toMatchObject({ state: "completed", step: 2, steers: [{ status: "injected", step: 2 }] });
    expect(model.requests[1]?.messages.slice(-2)).toEqual([
      { role: "assistant", content: [{ type: "text", text: "Here's the plan." }] },
      { role: "user", content: [{ type: "text", text: "Include the database", steerId: steered.ok ? steered.value.id : "" }] },
    ]);
  });

  it("delivers a message sent before the first model call together with the prompt", async () => {
    const model = new ScriptedModel([[text("ok"), stop]]);
    const h = harness({ model });
    // The turn starts on the next microtask, so it's still queued here.
    const id = submit(h, "Write the docs");
    expect(h.store.getTurn(id)?.state).toBe("queued");
    const steered = h.engine.turns.steer(h.sessionId, { prompt: "In British English" });
    expect(steered.ok).toBe(true);
    await h.engine.turns.whenIdle();
    expect(model.requests[0]?.messages).toEqual([
      { role: "user", content: [{ type: "text", text: "Write the docs" }, { type: "text", text: "In British English", steerId: steered.ok ? steered.value.id : "" }] },
    ]);
    expect(turnOf(h, id).steers).toMatchObject([{ status: "injected", step: 1 }]);
  });

  it("drops a pending message when the turn ends without another model call, and says so", async () => {
    const running = gate();
    const slow = tool({
      name: "build",
      effect: "idempotent",
      run: async (_args, context) => {
        running.open();
        await new Promise<void>((resolve) => context.signal.addEventListener("abort", () => resolve(), { once: true }));
        return { output: "stopped" };
      },
    });
    const h = harness({ model: new ScriptedModel([[call("c1", "build"), toolCalls]]), tools: [slow] });
    const seen = collect(h);
    const id = submit(h, "Build it");
    await running.wait;
    const steered = h.engine.turns.steer(h.sessionId, { prompt: "Use release mode" });
    expect(steered.ok).toBe(true);
    h.engine.turns.abort(id);
    await h.engine.turns.whenIdle();
    expect(turnOf(h, id)).toMatchObject({ state: "interrupted", steers: [{ status: "dropped", step: null }] });
    expect(steerEvents(seen).map((event) => (event as { status: string }).status)).toEqual(["pending", "dropped"]);
  });

  it("refuses to steer when nothing is running, and repeats a message sent with the same operation key once", async () => {
    const hold = gate();
    const h = harness({ model: new ScriptedModel([heldStep(hold.wait, [text("ok"), stop])]) });
    expect(h.engine.turns.steer(h.sessionId, { prompt: "hello" })).toMatchObject({ ok: false, error: { kind: "conflict" } });
    submit(h, "go");
    const first = h.engine.turns.steer(h.sessionId, { prompt: "and more", operationKey: "k1" });
    const again = h.engine.turns.steer(h.sessionId, { prompt: "and more", operationKey: "k1" });
    expect(first.ok && again.ok && again.value.id === first.value.id).toBe(true);
    expect(h.engine.turns.steer(h.sessionId, { prompt: "different", operationKey: "k1" })).toMatchObject({ ok: false, error: { kind: "conflict" } });
    expect(h.engine.turns.steer(h.sessionId, { prompt: "" })).toMatchObject({ ok: false, error: { kind: "invalid_input" } });
    hold.open();
    await h.engine.turns.whenIdle();
  });

  it("queues a message sent while a turn runs as the session's next turn", async () => {
    const hold = gate();
    const model = new ScriptedModel([heldStep(hold.wait, [text("first"), stop]), [text("second"), stop]]);
    const h = harness({ model });
    const first = submit(h, "one");
    const second = submit(h, "two");
    expect(turnOf(h, second).state).toBe("queued");
    hold.open();
    await h.engine.turns.whenIdle();
    expect([turnOf(h, first).state, turnOf(h, second).state]).toEqual(["completed", "completed"]);
    expect(model.requests[1]?.messages.map((message) => message.role)).toEqual(["user", "assistant", "user"]);
  });
});

describe("references and images (R2.6)", () => {
  const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

  it("sends each resolved reference and image after the prompt, and lists them on the turn", async () => {
    const model = new ScriptedModel([[text("Looked."), stop]]);
    const h = harness({ model });
    const reference = { type: "reference", kind: "file", label: "#File src/a.ts", source: "src/a.ts", text: "export const a = 1;\n" } as const;
    const image = { type: "image", name: "screen.png", mediaType: "image/png", data: PNG } as const;
    const id = submit(h, "What's wrong here?", { references: [reference], images: [image] });
    await h.engine.turns.whenIdle();
    expect(model.requests[0]?.messages[0]).toEqual({ role: "user", content: [{ type: "text", text: "What's wrong here?" }, reference, image] });
    expect(turnOf(h, id)).toMatchObject({ references: [{ kind: "file", label: "#File src/a.ts", source: "src/a.ts" }], images: [{ name: "screen.png", mediaType: "image/png", bytes: 70 }] });
    // Stored messages come back without image data or reference text.
    expect(h.engine.listMessages(h.sessionId)).toMatchObject({
      ok: true,
      value: [{ turnId: id, role: "user", parts: [{ type: "text" }, { type: "reference", kind: "file", source: "src/a.ts" }, { type: "image", name: "screen.png", bytes: 70 }] }, { role: "assistant" }],
    });
    const stored = h.engine.listMessages(h.sessionId);
    expect(JSON.stringify(stored)).not.toContain(PNG);
    expect(JSON.stringify(stored)).not.toContain("export const a");
  });

  it("refuses images for a model that can't read them, and references past the message's total budget", () => {
    const h = harness({ model: new ScriptedModel([]), checkModel: ({ model, images }) => (images && model === "x/text-only" ? "images: x/text-only can't read images" : null) });
    const image = { type: "image", name: "a.png", mediaType: "image/png", data: PNG } as const;
    expect(h.engine.turns.submit(h.sessionId, { prompt: "x", model: "x/text-only", images: [image] })).toMatchObject({ ok: false, error: { kind: "invalid_input", message: expect.stringContaining("can't read images") } });
    const big = (n: number) => ({ type: "reference", kind: "file", label: `#File ${n}`, source: `${n}.ts`, text: "x".repeat(90_000) }) as const;
    expect(h.engine.turns.submit(h.sessionId, { prompt: "x", references: [big(1), big(2), big(3)] })).toMatchObject({ ok: false, error: { kind: "invalid_input", message: expect.stringContaining("200000 characters together") } });
  });

  it("rejects an image that isn't a supported type or isn't base64", () => {
    const h = harness({ model: new ScriptedModel([]) });
    expect(h.engine.turns.submit(h.sessionId, { prompt: "x", images: [{ type: "image", name: "a.svg", mediaType: "image/svg+xml", data: PNG }] })).toMatchObject({ ok: false, error: { kind: "invalid_input" } });
    expect(h.engine.turns.submit(h.sessionId, { prompt: "x", images: [{ type: "image", name: "a.png", mediaType: "image/png", data: "not base64!" }] })).toMatchObject({ ok: false, error: { kind: "invalid_input" } });
  });
});

describe("agent, model, and effort (R2.10, R9.3)", () => {
  it("sends the session's model and effort, and a turn can override them", async () => {
    const model = new ScriptedModel([[text("a"), stop], [text("b"), stop]]);
    const h = harness({ model });
    expect(h.engine.updateSession(h.sessionId, { model: "anthropic/claude-sonnet-5", effort: "high" })).toMatchObject({ ok: true, value: { model: "anthropic/claude-sonnet-5", effort: "high" } });
    const first = submit(h, "one");
    await h.engine.turns.whenIdle();
    submit(h, "two", { model: null, effort: null });
    await h.engine.turns.whenIdle();
    expect(model.requests[0]).toMatchObject({ model: "anthropic/claude-sonnet-5", effort: "high" });
    expect(model.requests[1]).not.toHaveProperty("model");
    expect(model.requests[1]).not.toHaveProperty("effort");
    expect(turnOf(h, first)).toMatchObject({ model: "anthropic/claude-sonnet-5", effort: "high", agent: "build" });
  });

  it("refuses a model or effort the catalog doesn't allow, and drops an unsupported effort when only the model changes", () => {
    const check = ({ model, effort }: { readonly model: string | null; readonly effort: string | null }) => {
      if (model === "x/unknown") return "model: x/unknown isn't in the model catalog";
      if (model === "x/plain" && effort !== null) return "effort: x/plain has no reasoning effort setting";
      return null;
    };
    const h = harness({ model: new ScriptedModel([]), checkModel: check });
    expect(h.engine.updateSession(h.sessionId, { model: "x/unknown" })).toMatchObject({ ok: false, error: { kind: "invalid_input", message: expect.stringContaining("isn't in the model catalog") } });
    expect(h.engine.updateSession(h.sessionId, { model: "x/thinker", effort: "max" })).toMatchObject({ ok: true, value: { effort: "max" } });
    expect(h.engine.updateSession(h.sessionId, { model: "x/plain" })).toMatchObject({ ok: true, value: { model: "x/plain", effort: null } });
    expect(h.engine.updateSession(h.sessionId, { effort: "low" })).toMatchObject({ ok: false, error: { kind: "invalid_input" } });
    expect(h.engine.turns.submit(h.sessionId, { prompt: "x", model: "x/unknown" })).toMatchObject({ ok: false, error: { kind: "invalid_input" } });
  });

  it("switches agents mid-session without losing history; the plan agent gets only read-only tools", async () => {
    const model = new ScriptedModel([[text("Built."), stop], [call("c1", "write"), call("c2", "read"), toolCalls], [text("Here's the plan."), stop]]);
    let wrote = false;
    const tools = [
      tool({ name: "read", effect: "read-only", run: async () => ({ output: "contents" }) }),
      tool({
        name: "write",
        effect: "side-effect",
        run: async () => {
          wrote = true;
          return { output: "written" };
        },
      }),
    ];
    const h = harness({ model, tools });
    submit(h, "Build it");
    await h.engine.turns.whenIdle();
    expect(h.engine.updateSession(h.sessionId, { agent: "plan" })).toMatchObject({ ok: true, value: { agent: "plan" } });
    const planned = submit(h, "Now plan the next step");
    await h.engine.turns.whenIdle();

    expect(model.requests[0]?.tools.map((spec) => spec.name)).toEqual(["read", "write"]);
    expect(model.requests[1]?.tools.map((spec) => spec.name)).toEqual(["read"]);
    expect(model.requests[1]?.system).toContain("plan mode");
    // The first turn's conversation is still there for the new agent.
    expect(model.requests[1]?.messages.slice(0, 2)).toEqual([
      { role: "user", content: [{ type: "text", text: "Build it" }] },
      { role: "assistant", content: [{ type: "text", text: "Built." }] },
    ]);
    expect(wrote).toBe(false);
    expect(h.store.toolCallsForTurn(planned).map((record) => [record.name, record.status])).toEqual([
      ["write", "denied"],
      ["read", "completed"],
    ]);
    expect(turnOf(h, planned).agent).toBe("plan");
    expect(h.engine.updateSession(h.sessionId, { agent: "nobody" })).toMatchObject({ ok: false, error: { kind: "invalid_input" } });
    expect(h.engine.listAgents().map((agent) => agent.name)).toEqual(["build", "plan", "review", "security-verifier", "architect", "editor", "general", "context-gatherer", "project-setup", "spec-requirements", "spec-design", "spec-tasks", "spec-task-exec", "bugfix", "quick-spec"]);
  });

  it("streams the model's thinking and keeps it in history, but never sends it back", async () => {
    const model = new ScriptedModel([
      [{ type: "reasoning-delta", text: "Check the " }, { type: "reasoning-delta", text: "tests first." }, text("Tests pass."), stop],
      [text("ok"), stop],
    ]);
    const h = harness({ model });
    const seen = collect(h);
    submit(h, "Are the tests green?");
    await h.engine.turns.whenIdle();
    expect(seen.filter((event) => event.type === "turn.reasoning").map((event) => (event.data as { text: string }).text)).toEqual(["Check the ", "tests first."]);
    expect(h.store.history(h.sessionId)[1]).toEqual({ role: "assistant", content: [{ type: "reasoning", text: "Check the tests first." }, { type: "text", text: "Tests pass." }] });
  });
});

describe("titles, pins, search, and export (R2.11)", () => {
  it("titles a new session from its first prompt, then with the titler, unless the user renamed it", async () => {
    let answer = "Fix the flaky parser test";
    const h = harness({ model: new ScriptedModel([[text("a"), stop], [text("b"), stop]]), titler: async () => `"${answer}."` });
    const seen = collect(h);
    submit(h, "## The parser test\nkeeps failing on CI when the input has tabs, please fix it and add a regression test for it");
    expect(h.engine.getSession(h.sessionId)).toMatchObject({ ok: true, value: { title: "The parser test", titleSource: "auto" } });
    await h.engine.turns.whenTitled();
    expect(h.engine.getSession(h.sessionId)).toMatchObject({ ok: true, value: { title: "Fix the flaky parser test", titleSource: "auto" } });
    expect(seen.filter((event) => event.type === "session.updated")).toHaveLength(2);

    // A renamed session keeps its name.
    const other = harness({ model: new ScriptedModel([[text("a"), stop]]), titler: async () => answer });
    expect(other.engine.updateSession(other.sessionId, { title: "  Mine  " })).toMatchObject({ ok: true, value: { title: "Mine", titleSource: "user" } });
    answer = "Something else";
    submit(other, "hello there");
    await other.engine.turns.whenTitled();
    expect(other.engine.getSession(other.sessionId)).toMatchObject({ ok: true, value: { title: "Mine" } });
    await h.engine.turns.whenIdle();
    await other.engine.turns.whenIdle();
  });

  it("lists pinned sessions first", () => {
    let now = Date.parse("2026-09-26T12:00:00Z");
    const h = harness({ model: new ScriptedModel([]), clock: () => (now += 1000) });
    const newer = h.engine.createSession({ title: "Newer" });
    if (!newer.ok) throw new Error(newer.error.message);
    expect(h.engine.listSessions()[0]?.id).toBe(newer.value.id);
    expect(h.engine.updateSession(h.sessionId, { pinned: true })).toMatchObject({ ok: true, value: { pinned: true } });
    expect(h.engine.listSessions().map((session) => session.id)).toEqual([h.sessionId, newer.value.id]);
    expect(h.engine.updateSession(h.sessionId, {})).toMatchObject({ ok: false, error: { kind: "invalid_input" } });
  });

  it("finds sessions by title and by message text, pinned first, with the matched words marked", async () => {
    const model = new ScriptedModel([[text("The parser's tokenizer drops tabs."), stop], [text("Sure."), stop]]);
    const h = harness({ model });
    submit(h, "Why does it fail?");
    await h.engine.turns.whenIdle();
    const other = h.engine.createSession({ title: "Parser rewrite" });
    if (!other.ok) throw new Error(other.error.message);

    const byWord = h.engine.searchSessions({ q: "tokeniz" });
    expect(byWord).toMatchObject({ ok: true, value: { results: [{ session: { id: h.sessionId }, match: { in: "message", role: "assistant" } }] } });
    if (byWord.ok && byWord.value.results[0]?.match.in === "message") {
      const { snippet, ranges } = byWord.value.results[0].match;
      expect(ranges.map(([start, length]) => snippet.slice(start, start + length))).toEqual(["tokenizer"]);
    }
    const both = h.engine.searchSessions({ q: "parser" });
    expect(both.ok && both.value.results.map((hit) => [hit.session.id, hit.match.in])).toEqual([
      [other.value.id, "title"],
      [h.sessionId, "message"],
    ]);
    h.engine.updateSession(h.sessionId, { pinned: true });
    const pinned = h.engine.searchSessions({ q: "parser" });
    expect(pinned.ok && pinned.value.results[0]?.session.id).toBe(h.sessionId);
    // Search syntax in the box is plain text, never an FTS5 query.
    expect(h.engine.searchSessions({ q: 'parser" OR NEAR(' })).toMatchObject({ ok: true });
    expect(h.engine.searchSessions({ q: "   " })).toMatchObject({ ok: false, error: { kind: "invalid_input" } });
  });

  it("exports a session as Markdown and as JSON, without image data", async () => {
    const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
    const model = new ScriptedModel([
      [{ type: "reasoning-delta", text: "Look at `main`." }, text("Reading."), call("c1", "read"), toolCalls],
      [text("It exits early."), stop],
    ]);
    const h = harness({ model, tools: [tool({ name: "read", effect: "read-only", run: async () => ({ output: "SECRET-TOOL-OUTPUT" }) })] });
    h.engine.updateSession(h.sessionId, { title: "Why it exits" });
    submit(h, "Why does it exit?", { references: [{ type: "reference", kind: "file", label: "#File main.ts", source: "main.ts", text: "process.exit(0)" }], images: [{ type: "image", name: "shot.png", mediaType: "image/png", data: PNG }] });
    await h.engine.turns.whenIdle();

    const markdown = h.engine.exportSession(h.sessionId, { format: "markdown" });
    expect(markdown).toMatchObject({ ok: true, value: { mediaType: "text/markdown", filename: expect.stringMatching(/^mermaide-why-it-exits-\d{4}-\d{2}-\d{2}\.md$/) } });
    const md = markdown.ok ? markdown.value.content : "";
    expect(md).toContain("# Why it exits");
    expect(md).toContain("## You\n\nWhy does it exit?");
    expect(md).toContain("> #File main.ts (`main.ts`)");
    expect(md).toContain("> Image: shot.png (image/png, 70 B)");
    expect(md).toContain("<details><summary>Thinking</summary>");
    expect(md).toContain("- Tool `read`: completed");
    expect(md).toContain("It exits early.");
    expect(md).not.toContain("SECRET-TOOL-OUTPUT");

    const json = h.engine.exportSession(h.sessionId, { format: "json" });
    const parsed: unknown = json.ok ? JSON.parse(json.value.content) : undefined;
    expect(parsed).toMatchObject({ format: "mermaide-session", version: 1, session: { id: h.sessionId, title: "Why it exits" } });
    expect(json.ok && json.value.content).toContain("SECRET-TOOL-OUTPUT");
    expect(json.ok && json.value.content).not.toContain(PNG);
  });
});

describe("title and search helpers", () => {
  it("makes short titles from prompts and model replies", () => {
    expect(titleFromPrompt("\n\n- fix   the build\nmore")).toBe("fix the build");
    expect(titleFromPrompt("a ".repeat(100)).length).toBeLessThanOrEqual(60);
    expect(cleanTitle('Title: "Speed up CI".\nextra')).toBe("Speed up CI");
    expect(cleanTitle("<think>hmm</think>\n\n")).toBeNull();
  });
  it("quotes every word of a search and marks match ranges", () => {
    expect(ftsQuery('foo "bar" OR')).toBe('"foo" "bar" "OR"*');
    expect(ftsQuery("  ** ")).toBeNull();
    expect(unmark("a \u0002bc\u0003 d")).toEqual({ text: "a bc d", ranges: [[2, 2]] });
  });
});
