// The tool-action pipeline's order (design: "Engine principles"): exclusion → policy →
// PreToolUse → snapshot/journal → execution → redaction → PostToolUse, and a denial at any step
// stops the steps after it. Real SQLite and the real turn engine; each step records itself.
import { err, ok, type SessionId } from "@mermaide/protocol";
import { createSessionStore } from "@mermaide/storage";
import { describe, expect, it } from "vitest";
import { defaultIds, EventBus, TurnEngine, type ExclusionCheck, type ToolHooks, type ToolPolicy, type TurnCheckpoints } from "../src/index.ts";
import { call, harness, ScriptedModel, stop, text, tool, toolCalls } from "./support/scripted.ts";

type Deny = "exclusion" | "policy" | "pre" | "checkpoint" | null;

function pipeline(options: { readonly deny: Deny; readonly effect?: "read-only" | "side-effect" }) {
  const trace: string[] = [];
  const h = harness({});
  const exclusion: ExclusionCheck = {
    check(action) {
      trace.push(`exclusion:${action.target}`);
      return options.deny === "exclusion" ? { excluded: true, reason: "excluded by .mermaideignore" } : { excluded: false };
    },
  };
  const policy: ToolPolicy = {
    decide({ name }) {
      trace.push(`policy:${name}`);
      return options.deny === "policy" ? { decision: "deny", reason: "a workspace rule denies it" } : "allow";
    },
  };
  const hooks: ToolHooks = {
    preToolUse(input) {
      trace.push(`pre:${input.name}`);
      return Promise.resolve(options.deny === "pre" ? { decision: "deny", reason: "the hook said no" } : { decision: "allow" });
    },
    postToolUse(input) {
      trace.push(`post:${input.name}:${input.output}`);
      return Promise.resolve({ feedback: "lint is clean" });
    },
  };
  const checkpoints: TurnCheckpoints = {
    beforeEdit() {
      trace.push("checkpoint");
      return Promise.resolve(options.deny === "checkpoint" ? err({ kind: "unavailable", message: "git is broken" }) : ok(undefined));
    },
    restoring: () => false,
  };
  const redactor = {
    redact(value: string, redactOptions?: { readonly path?: string }) {
      trace.push(`redact:${redactOptions?.path ?? "-"}`);
      return { text: value.replaceAll("sk-live-secret", "[redacted:test]") };
    },
  };
  const edit = tool({
    name: "edit",
    effect: options.effect ?? "side-effect",
    permissions: () => [{ kind: "write", target: "src/a.ts" }],
    run: () => {
      trace.push("run:edit");
      return Promise.resolve({ output: "edited, key sk-live-secret", editedFiles: ["src/a.ts"], sourcePath: "src/a.ts" });
    },
  });
  const model = new ScriptedModel([[call("c1", "edit", { path: "src/a.ts" }), toolCalls], [text("Done."), stop]]);
  const clock = Date.now;
  // A turn engine of its own over the harness's database (the harness made the session).
  const turns = new TurnEngine({ sessions: createSessionStore(h.db), turns: h.store, events: new EventBus({ capacity: 1000, clock }), clock, ids: defaultIds(clock), model, tools: [edit], policy, redactor, exclusion, hooks, checkpoints });
  return { trace, turns, h };
}

async function runOnce(turns: TurnEngine, sessionId: SessionId) {
  const submitted = turns.submit(sessionId, { prompt: "edit it" });
  if (!submitted.ok) throw new Error(submitted.error.message);
  await turns.whenIdle();
  const turn = turns.get(submitted.value.id);
  if (!turn.ok) throw new Error(turn.error.message);
  return turn.value;
}

describe("the tool-action pipeline", () => {
  it("runs exclusion, policy, PreToolUse, checkpoint, execution, redaction, then PostToolUse", async () => {
    const { trace, turns, h } = pipeline({ deny: null });
    const turn = await runOnce(turns, h.sessionId);
    expect(turn.state).toBe("completed");
    expect(trace).toEqual(["exclusion:src/a.ts", "policy:edit", "pre:edit", "checkpoint", "run:edit", "redact:src/a.ts", "post:edit:edited, key [redacted:test]", "redact:-"]);
    const [saved] = h.store.toolCallsForTurn(turn.id);
    expect(saved).toMatchObject({ status: "completed", editedFiles: ["src/a.ts"] });
    // PostToolUse sees and saves only redacted text; its feedback follows the result.
    expect(saved?.output).toBe("edited, key [redacted:test]\n\nPostToolUse hook: lint is clean");
  });

  it.each([
    ["exclusion", ["exclusion:src/a.ts"], "Denied: excluded by .mermaideignore."],
    ["policy", ["exclusion:src/a.ts", "policy:edit"], "Denied by policy: a workspace rule denies it"],
    ["pre", ["exclusion:src/a.ts", "policy:edit", "pre:edit", "redact:-"], "Blocked by a PreToolUse hook: the hook said no"],
  ] as const)("stops at a %s denial: nothing after it runs", async (deny, expected, output) => {
    const { trace, turns, h } = pipeline({ deny });
    const turn = await runOnce(turns, h.sessionId);
    expect(turn.state).toBe("completed");
    expect(trace).toEqual(expected);
    expect(h.store.toolCallsForTurn(turn.id)[0]).toMatchObject({ status: "denied", isError: true, output });
  });

  it("stops at a failed checkpoint: the call doesn't run and the turn fails", async () => {
    const { trace, turns, h } = pipeline({ deny: "checkpoint" });
    const turn = await runOnce(turns, h.sessionId);
    expect(turn).toMatchObject({ state: "failed", error: "git is broken" });
    expect(trace).toEqual(["exclusion:src/a.ts", "policy:edit", "pre:edit", "checkpoint"]);
    expect(h.store.toolCallsForTurn(turn.id)[0]).toMatchObject({ status: "failed", output: "Not run: git is broken" });
  });

  it("takes no checkpoint for a read-only call", async () => {
    const { trace, turns, h } = pipeline({ deny: null, effect: "read-only" });
    await runOnce(turns, h.sessionId);
    expect(trace).not.toContain("checkpoint");
    expect(trace.indexOf("pre:edit")).toBeLessThan(trace.indexOf("run:edit"));
  });
});
