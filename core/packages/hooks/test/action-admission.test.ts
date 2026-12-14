import { expect, it } from "vitest";
import { NO_HOOK_CAUSE } from "@mermaide/engine";
import { HookEngine } from "../src/index.ts";
import { hookItem } from "./support.ts";

const items = [hookItem("guard", [{ name: "Command", trigger: "PreToolUse", action: { type: "command", command: "echo approved" } }, { name: "Agent", trigger: "PreToolUse", action: { type: "agent", prompt: "Approved agent reminder" } }])];
const event = { trigger: "PreToolUse" as const, sessionId: null, cause: NO_HOOK_CAUSE, toolName: "read" };

it("rechecks cached hook source admission immediately before command and agent actions", async () => {
  let approved = true; const commands: string[] = [];
  const engine = new HookEngine({ workspace: "/ws", items: () => items, admitted: () => approved, redact: (text) => text, run: async (input) => { commands.push(input.command); return { kind: "exited", code: 0, stdout: "", stderr: "", sandboxed: true }; } });
  expect(engine.hooks).toHaveLength(2); approved = false;
  const outcome = await engine.fire(event);
  expect(commands).toEqual([]); expect(outcome.reminders).toEqual([]); expect(outcome.fired).toEqual([]); expect(outcome.suppressed).toHaveLength(2);
  expect(await engine.runNow("hook:guard/Command")).toBeUndefined();
});

it("does not run a hook whose admission changes after filtering, and still runs admitted siblings", async () => {
  let commandApproved = true; const commands: string[] = [];
  const other = hookItem("other", [{ name: "Other", trigger: "PreToolUse", action: { type: "command", command: "echo other" } }]);
  const engine = new HookEngine({ workspace: "/ws", items: () => { commandApproved = false; return [...items, other]; }, admitted: (item) => item.id === "hook:other" || commandApproved, redact: (text) => text, run: async (input) => { commands.push(input.command); return { kind: "exited", code: 0, stdout: "", stderr: "", sandboxed: true }; } });
  const outcome = await engine.fire(event);
  expect(commands).toEqual(["echo other"]); expect(outcome.fired).toEqual(["hook:other/Other"]); expect(outcome.reminders).toEqual([]);
});

it("treats an unavailable admission check as denied rather than running cached content", async () => {
  let runs = 0;
  const engine = new HookEngine({ workspace: "/ws", items: () => items, admitted: () => { throw new Error("Admission unavailable"); }, redact: (text) => text, run: async () => { runs++; return { kind: "exited", code: 0, stdout: "", stderr: "", sandboxed: true }; } });
  expect((await engine.fire(event)).fired).toEqual([]); expect(runs).toBe(0);
});
