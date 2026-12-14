import { expect, it } from "vitest";
import { NO_HOOK_CAUSE } from "@mermaide/engine";
import { CommandRunner, HookEngine, type CommandRun } from "../src/index.ts";
import { command, hookItem } from "./support.ts";

it("passes host-owned foreign variables and literal preparation through the shared hook path", async () => {
  const original = hookItem("plugin", [command("check", "PreToolUse", 'echo "$CLAUDE_PLUGIN_ROOT" "$env:CORE_SECRET"')]);
  const item = { ...original, pearl: { manifest: "/owned/.claude-plugin/plugin.json", literalConfig: true, env: { CLAUDE_PLUGIN_ROOT: "/owned", CLAUDE_PLUGIN_DATA: "/data", CLAUDE_PROJECT_DIR: "/workspace" } } };
  const runs: CommandRun[] = []; let admitted = true;
  const engine = new HookEngine({ workspace: "/workspace", items: () => [item], admitted: () => admitted, redact: text => text, run: async input => { runs.push(input); return { kind: "exited", code: 0, stdout: "", stderr: "", sandboxed: true }; } });
  const event = { sessionId: "owned-fixture", trigger: "PreToolUse" as const, cause: NO_HOOK_CAUSE, toolName: "read", toolInput: {} };
  await engine.fire(event);
  expect(runs[0]).toMatchObject({ literalConfig: true, env: { CLAUDE_PLUGIN_ROOT: "/owned", CLAUDE_PLUGIN_DATA: "/data", CLAUDE_PROJECT_DIR: "/workspace" }, command: 'echo "$CLAUDE_PLUGIN_ROOT" "$env:CORE_SECRET"' });
  admitted = false; await engine.fire(event); expect(runs).toHaveLength(1);
});

it("does not resolve foreign hook syntax through Core secret references", async () => {
  let prepared = 0, reached = false;
  const runner = new CommandRunner({ env: {}, shell: "/bin/sh", secrets: { prepare: async () => { prepared++; throw new Error("Unexpected secret lookup"); } }, profile: () => ({ writable: [], readOnly: [], denyRead: { home: "/", patterns: [], paths: [] }, network: { kind: "none" } }), sandbox: { wrap: async target => { reached = true; expect(target.args).toEqual(["-c", 'echo "$env:CORE_SECRET"']); expect(target.env.CLAUDE_PLUGIN_ROOT).toBe("/owned path"); throw new Error("Captured without executing"); } } });
  await runner.run({ command: 'echo "$env:CORE_SECRET"', cwd: "/", timeoutSec: 1, label: "owned fixture", literalConfig: true, env: { CLAUDE_PLUGIN_ROOT: "/owned path" } });
  expect(prepared).toBe(0); expect(reached).toBe(true);
});
