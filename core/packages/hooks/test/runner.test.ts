// Command hooks for real: /bin/sh under the OS sandbox (Seatbelt on macOS, bubblewrap + seccomp
// on Linux) with the workspace's profile, the event JSON on stdin, timeouts, the exit-code
// semantics, JSON `permissionDecision`, and `$env:` references resolved at spawn with the
// value redacted before anything reaches the model. Where the OS has no sandbox the sandbox
// check is skipped, unless MERMAIDE_SANDBOX_REQUIRED=1 (CI). The POSIX shell lines are skipped on
// Windows, where hooks run under PowerShell; "the hook shell" runs everywhere.
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { NO_HOOK_CAUSE } from "@mermaide/engine";
import { environmentLookup, floorContext, SecretReferences } from "@mermaide/policy";
import { profileFromFloors } from "@mermaide/sandbox";
import { defaultShell } from "@mermaide/tools";
import { afterAll, describe, expect, it } from "vitest";
import { ROSETTA, ROSETTA_NO_SECCOMP } from "../../sandbox/test/support/rosetta.ts";
import { CommandRunner, parseHookOutput } from "../src/index.ts";
import { command, hookItem, SECRET, setup } from "./support.ts";

const env = await setup();
afterAll(() => rmSync(env.base, { recursive: true, force: true }));
const required = process.env.MERMAIDE_SANDBOX_REQUIRED === "1";
const pre = { trigger: "PreToolUse" as const, sessionId: "ses_test", cause: NO_HOOK_CAUSE, toolName: "write", toolInput: { path: "src/a.ts", content: "x" } };

describe.skipIf(process.platform === "win32")("command hooks", () => {
  it("get the event JSON on stdin, in the workspace, with the hook's event and cause in the environment", async () => {
    const engine = env.engine([hookItem("capture", [command("capture", "PreToolUse", 'cat > event.json; echo "$MERMAIDE_HOOK_EVENT $MERMAIDE_HOOK_CAUSE token=${MERMAIDE_HOOKS_TEST_TOKEN:-unset}" > env.txt')])]);
    const outcome = await engine.fire(pre);
    expect(outcome).toMatchObject({ fired: ["hook:capture/capture"], block: null, ask: null });
    expect(JSON.parse(readFileSync(join(env.ws, "event.json"), "utf8"))).toEqual({ hook_event_name: "PreToolUse", session_id: "ses_test", cwd: env.ws, workspace: env.ws, tool_name: "write", tool_input: { path: "src/a.ts", content: "x" } });
    // Secrets by name are filtered out of the environment, as for the shell tool.
    expect(readFileSync(join(env.ws, "env.txt"), "utf8")).toBe('PreToolUse {"hooks":["hook:capture/capture"],"depth":1} token=unset\n');
  });

  it("exit 0: continues, and stdout is context on PreToolUse but not on PostToolUse", async () => {
    const items = [hookItem("say", [command("pre", "PreToolUse", "echo checked; exit 0"), command("post", "PostToolUse", "echo checked; exit 0")])];
    const engine = env.engine(items);
    expect(await engine.fire(pre)).toMatchObject({ block: null, context: ["checked"], feedback: [] });
    expect(await engine.fire({ ...pre, trigger: "PostToolUse", toolResponse: { output: "ok", isError: false } })).toMatchObject({ block: null, context: [], feedback: [] });
  });

  it("exit 2: blocks PreToolUse with stderr; on PostToolUse stderr is feedback", async () => {
    const engine = env.engine([hookItem("gate", [command("pre", "PreToolUse", "echo 'no writes to src/' >&2; exit 2"), command("post", "PostToolUse", "echo 'lint: 2 errors' >&2; exit 2")])]);
    const blocked = await engine.fire(pre);
    expect(blocked.block).toEqual({ reason: "no writes to src/", hooks: ["hook:gate/pre"] });
    expect(blocked.cause).toEqual({ hooks: ["hook:gate/pre"], depth: 1 });
    const post = await engine.fire({ ...pre, trigger: "PostToolUse", toolResponse: { output: "ok", isError: false } });
    expect(post).toMatchObject({ block: null, feedback: ["lint: 2 errors"] });
  });

  it("any other exit code blocks nothing and is logged", async () => {
    env.logs.length = 0;
    const engine = env.engine([hookItem("broken", [command("broken", "PreToolUse", "echo oops >&2; exit 7")])]);
    expect(await engine.fire(pre)).toMatchObject({ fired: ["hook:broken/broken"], block: null, ask: null, context: [] });
    expect(env.logs).toContainEqual({ message: "a hook command failed; nothing was blocked", data: expect.objectContaining({ hook: "hook:broken/broken", code: 7 }) });
  });

  it("a command past its timeout is stopped with its process group, blocks nothing, and is logged", async () => {
    env.logs.length = 0;
    const releasedBefore = env.released.count;
    const engine = env.engine([hookItem("slow", [command("slow", "PreToolUse", "sleep 30 & sleep 30; exit 2", { timeout: 1 })])]);
    const started = Date.now();
    const outcome = await engine.fire(pre);
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(outcome.block).toBeNull();
    expect(env.logs).toContainEqual({ message: "a hook command timed out and was stopped; nothing was blocked", data: expect.objectContaining({ hook: "hook:slow/slow", timeoutSec: 1 }) });
    // The sandbox's resources are released for a stopped command too.
    expect(env.released.count).toBe(releasedBefore + 1);
  });

  it.each([
    ["allow", '{"permissionDecision":"allow"}', { block: null, ask: null }],
    ["deny", '{"permissionDecision":"deny","permissionDecisionReason":"protected path"}', { block: { reason: "protected path", hooks: ["hook:decide/decide"] }, ask: null }],
    ["ask", '{"hookSpecificOutput":{"permissionDecision":"ask","permissionDecisionReason":"touches the release config"}}', { block: null, ask: expect.objectContaining({ reason: "touches the release config" }) }],
  ])("a JSON permissionDecision %s on stdout", async (_name, stdout, expected) => {
    const engine = env.engine([hookItem("decide", [command("decide", "PreToolUse", `printf '%s' '${stdout}'`)])]);
    const outcome = await engine.fire(pre);
    expect(outcome).toMatchObject(expected);
    // A decision isn't also context.
    expect(outcome.context).toEqual([]);
  });

  it("resolves $env: references at spawn, and the value never reaches the model", async () => {
    const engine = env.engine([hookItem("secret", [command("secret", "PreToolUse", 'printf %s "$env:HOOK_TEST_SECRET" > secret.txt; echo "key=$env:HOOK_TEST_SECRET"; echo "again $env:HOOK_TEST_SECRET" >&2; exit 2')])]);
    const outcome = await engine.fire(pre);
    expect(readFileSync(join(env.ws, "secret.txt"), "utf8")).toBe(SECRET);
    expect(outcome.block?.reason).toBe("again [redacted:$env:HOOK_TEST_SECRET]");
    expect(JSON.stringify(outcome)).not.toContain(SECRET);
  });

  it("doesn't start a command whose $env: reference isn't set", async () => {
    env.logs.length = 0;
    const engine = env.engine([hookItem("unset", [command("unset", "PreToolUse", "echo $env:HOOK_NOT_SET > never.txt; exit 2")])]);
    expect((await engine.fire(pre)).block).toBeNull();
    expect(existsSync(join(env.ws, "never.txt"))).toBe(false);
    expect(env.logs).toContainEqual({ message: "a hook command didn't start; nothing was blocked", data: expect.objectContaining({ message: expect.stringContaining("$env:HOOK_NOT_SET isn't set") }) });
  });

  it.skipIf(!env.available && !required)("runs inside the sandbox: writes outside the workspace fail", async ({ skip }) => {
    skip(ROSETTA, ROSETTA_NO_SECCOMP);
    expect(env.available).toBe(true);
    const engine = env.engine([hookItem("escape", [command("escape", "PostFileSave", `echo escaped > ${env.outside}/escape.txt; echo inside > inside.txt`)])]);
    await engine.fire({ trigger: "PostFileSave", sessionId: null, cause: NO_HOOK_CAUSE, filePath: "a.ts" });
    expect(existsSync(join(env.outside, "escape.txt"))).toBe(false);
    expect(readFileSync(join(env.ws, "inside.txt"), "utf8")).toBe("inside\n");
  });

  it("releases every wrapped process", () => {
    expect(env.released.count).toBe(env.released.wrapped);
  });
});

describe("the hook shell", () => {
  it("is the shell tool's choice for the platform: /bin/sh on POSIX, powershell.exe on Windows", () => {
    const options = { sandbox: env.sandbox, profile: () => profileUnused(), secrets: new SecretReferences({ lookups: [] }) };
    expect(new CommandRunner({ ...options, platform: "win32" }).shell).toBe("powershell.exe");
    expect(new CommandRunner({ ...options, platform: "linux" }).shell).toBe("/bin/sh");
    expect(new CommandRunner({ ...options, platform: "darwin" }).shell).toBe("/bin/sh");
    expect(new CommandRunner({ ...options, platform: "win32", shell: "C:\\Program Files\\Git\\bin\\bash.exe" }).shell).toBe("C:\\Program Files\\Git\\bin\\bash.exe");
    // The shell tool's side of the same helper: the user's $SHELL on POSIX, PowerShell on Windows.
    expect(defaultShell({ posix: "user", platform: "darwin", env: { SHELL: "/bin/zsh" } })).toBe("/bin/zsh");
    expect(defaultShell({ posix: "user", platform: "win32", env: { SHELL: "/bin/zsh" } })).toBe("powershell.exe");
  });

  it.each([
    ["win32", "powershell.exe", 'echo "$env:HOOK_TEST_SECRET"'],
    ["linux", "/bin/sh", 'echo "${HOOK_TEST_SECRET}"'],
    ["darwin", "/bin/sh", 'echo "${HOOK_TEST_SECRET}"'],
  ] as const)("writes $env: references in the %s shell's syntax, with the value only in the child's environment", async (platform, shell, line) => {
    // The sandbox records what would start, then refuses, so nothing runs (no PowerShell here).
    const started: { file: string; args: readonly string[]; env: Readonly<Record<string, string>> }[] = [];
    const sandbox = {
      wrap: (target: { file: string; args: readonly string[]; env: Readonly<Record<string, string>> }) => {
        started.push(target);
        return Promise.reject(new Error("recorded"));
      },
    };
    const secrets = new SecretReferences({ lookups: [environmentLookup({ HOOK_TEST_SECRET: SECRET })] });
    const input = { command: 'echo "$env:HOOK_TEST_SECRET"', cwd: env.ws, input: {}, timeoutSec: 5, label: "hook:test" };
    const floors = floorContext({ workspace: env.ws, tempDirs: [], git: { defaultBranches: () => ["main"], currentBranch: () => null } });
    const outcome = await new CommandRunner({ sandbox, profile: () => profileFromFloors(floors, { toolCaches: false }), secrets, env: {}, platform }).run(input);
    expect(outcome).toEqual({ kind: "failed", message: "the sandbox couldn't be set up (recorded)" });
    expect(started.map((target) => [target.file, ...target.args])).toEqual([[shell, "-c", line]]);
    expect(JSON.stringify(started[0]?.args)).not.toContain(SECRET);
    expect(started[0]?.env.HOOK_TEST_SECRET).toBe(SECRET);
    expect(input.command).toBe('echo "$env:HOOK_TEST_SECRET"');
  });
  it("runs a hook end to end on this OS, under its default shell", async () => {
    // `echo` and `exit` mean the same under /bin/sh and PowerShell. The runner first, so a failure shows its code and stderr.
    expect(await env.runner.run({ command: "echo portable-hook; exit 0", cwd: env.ws, input: {}, timeoutSec: 30, label: "hook:portable" })).toMatchObject({ kind: "exited", code: 0, stdout: expect.stringContaining("portable-hook") });
    const engine = env.engine([hookItem("portable", [command("portable", "PreToolUse", "echo portable-hook; exit 0")])]);
    expect(await engine.fire(pre)).toMatchObject({ fired: ["hook:portable/portable"], block: null, context: ["portable-hook"] });
    expect(env.runner.shell).toBe(process.platform === "win32" ? "powershell.exe" : "/bin/sh");
  });
});

const profileUnused = (): never => {
  throw new Error("not used: nothing runs");
};

describe("hook stdout JSON", () => {
  it("reads decisions top level or under hookSpecificOutput, and ignores other text", () => {
    expect(parseHookOutput('{"permissionDecision":"deny","permissionDecisionReason":" no "}')).toEqual({ decision: "deny", reason: "no" });
    expect(parseHookOutput('{"hookSpecificOutput":{"permissionDecision":"ask","additionalContext":"ctx"}}')).toEqual({ decision: "ask", context: "ctx" });
    expect(parseHookOutput('{"permissionDecision":"maybe"}')).toEqual({});
    expect(parseHookOutput("all good")).toBeNull();
    expect(parseHookOutput("{not json")).toBeNull();
  });
});
