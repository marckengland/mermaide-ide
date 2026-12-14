// The shell tool for real: node-pty, under the OS sandbox (Seatbelt on macOS, bubblewrap +
// seccomp on Linux), with `$env:` references resolved at spawn and the Core's redactor told the
// values. Where the OS has no sandbox the sandbox checks are skipped, unless
// MERMAIDE_SANDBOX_REQUIRED=1 (CI), which makes that a failure. Windows has no /bin/sh and no
// sandbox yet: skipped there.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { environmentLookup, floorContext, Redactor, SecretReferences } from "@mermaide/policy";
import { profileFromFloors, Sandbox } from "@mermaide/sandbox";
import { afterAll, describe, expect, it } from "vitest";
import { ROSETTA, ROSETTA_NO_SECCOMP, ROSETTA_WATCHER } from "../../sandbox/test/support/rosetta.ts";
import { commandEnv, defaultShell, FileWatcher, HeadTailBuffer, plainText, shellTool, Workspace } from "../src/index.ts";
import { context } from "./support.ts";

const linux = process.platform === "linux";
const required = process.env.MERMAIDE_SANDBOX_REQUIRED === "1";
// On Linux the sandbox gives every process a private /tmp, so the workspace lives under home there.
const base = realpathSync(mkdtempSync(join(linux ? homedir() : tmpdir(), "mermaide-shell-")));
const ws = join(base, "ws");
const outside = join(base, "outside");
mkdirSync(ws);
mkdirSync(outside);
afterAll(async () => {
  await watcher.close();
  await guardedWatcher.close();
  rmSync(base, { recursive: true, force: true });
});

const SECRET = "sk-proj-Zq8vY2mN4kL7pR1tW9xB3cD6fG0hJ5sA";
const redactor = new Redactor();
const secrets = new SecretReferences({ lookups: [environmentLookup({ MERMAIDE_SHELL_TEST_KEY: SECRET })], known: redactor });
const sandbox = await Sandbox.detect();
const available = sandbox.status().available;
// The OS temp folder is writable in the sandbox, and `outside` is in it: give the profile a temp folder of its own.
mkdirSync(join(base, "tmp"));
const floors = floorContext({ workspace: ws, tempDirs: [join(base, "tmp")], git: { defaultBranches: () => ["main"], currentBranch: () => null } });
const watcher = new FileWatcher({ root: realpathSync(ws), quietMs: 300 });
const tool = shellTool({
  workspace: new Workspace(ws),
  sandbox,
  profile: () => profileFromFloors(floors, { toolCaches: false }),
  secrets,
  watcher,
  shell: "/bin/sh",
  env: { PATH: process.env.PATH, HOME: process.env.HOME, MERMAIDE_TOOLS_TEST_TOKEN: "hidden", PLAIN: "visible" },
  defaultTimeoutSec: 20,
});

// A workspace with `.mermaide/permissions.yaml` and no lock.json, as most are: on Linux bwrap
// blocks the missing lock.json by mounting an empty read-only file there, which it creates on
// the host (Sandbox.isHostArtifact), and the watcher is wired the way the Core wires it.
const guardedWs = join(base, "guarded");
const permissionsFile = join(guardedWs, ".mermaide", "permissions.yaml");
const lockFile = join(guardedWs, ".mermaide", "lock.json");
mkdirSync(join(guardedWs, ".mermaide"), { recursive: true });
writeFileSync(permissionsFile, "version: 1\n");
const guardedFloors = floorContext({ workspace: guardedWs, tempDirs: [join(base, "tmp")], git: { defaultBranches: () => ["main"], currentBranch: () => null } });
const guardedWatcher = new FileWatcher({ root: realpathSync(guardedWs), quietMs: 300, isArtifact: (file) => sandbox.isHostArtifact(file) });
const guarded = shellTool({ workspace: new Workspace(guardedWs), sandbox, profile: () => profileFromFloors(guardedFloors, { toolCaches: false }), secrets, watcher: guardedWatcher, shell: "/bin/sh", env: { PATH: process.env.PATH, HOME: process.env.HOME }, defaultTimeoutSec: 20 });

describe.skipIf(process.platform === "win32")("the shell tool", () => {
  it("declares a shell action for the policy, with its folder", () => {
    expect(tool.permissions?.({ command: "npm test", cwd: "." })).toEqual([{ kind: "shell", target: "npm test", cwd: realpathSync(ws) }]);
    expect(tool.effect).toBe("side-effect");
    expect(tool.usesProcess).toBe(true);
  });

  it("runs in a real PTY, resolves $env: at spawn, and reports the files it changed", async ({ skip }) => {
    skip(ROSETTA, ROSETTA_WATCHER);
    const result = await tool.run(
      { command: 'test -t 1 && echo "on a tty"; echo "key=$env:MERMAIDE_SHELL_TEST_KEY"; printf %s "$env:MERMAIDE_SHELL_TEST_KEY" > secret.txt; mkdir -p out && echo made > out/made.txt; echo "token=${MERMAIDE_TOOLS_TEST_TOKEN:-unset} plain=$PLAIN"; exit 3' },
      context(),
    );
    expect(result.isError).toBe(true);
    expect(result.output).toContain("on a tty");
    expect(result.output).toContain("token=unset plain=visible");
    expect(result.output).toContain("Exit code: 3");
    // The value reached the process, and the pipeline's redaction step replaces it in the output.
    expect(readFileSync(join(ws, "secret.txt"), "utf8")).toBe(SECRET);
    expect(result.output).toContain(`key=${SECRET}`);
    const redacted = redactor.redact(result.output).text;
    expect(redacted).not.toContain(SECRET);
    expect(redacted).toContain("key=[redacted:$env:MERMAIDE_SHELL_TEST_KEY]");
    // The watcher saw the command's edits, for review.
    expect(result.editedFiles).toEqual(["out/made.txt", "secret.txt"]);
    expect(result.output.includes("Sandbox: off")).toBe(!available);
  });

  it("doesn't run a command whose secret reference isn't set", async () => {
    const result = await tool.run({ command: "echo $env:MERMAIDE_NOT_SET > never.txt" }, context());
    expect(result).toMatchObject({ isError: true, output: expect.stringContaining("$env:MERMAIDE_NOT_SET isn't set") });
    expect(existsSync(join(ws, "never.txt"))).toBe(false);
  });

  it("stops a command at its timeout with exit code 124", async () => {
    const started = Date.now();
    const result = await tool.run({ command: "echo started; sleep 30", timeoutSec: 1 }, context());
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(result).toMatchObject({ isError: true, output: expect.stringContaining("Timed out after 1 s and was stopped (exit code 124)") });
    expect(result.output).toContain("started");
  });

  it("stops the command's process group when the turn aborts", async () => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 500);
    const result = await tool.run({ command: "sleep 30 & sleep 30; echo never" }, context(controller.signal));
    expect(result.output).toContain("Stopped: the turn was aborted.");
    expect(result.output).not.toContain("never");
  });

  it("refuses a folder outside the workspace", async () => {
    expect(await tool.run({ command: "pwd", cwd: outside }, context())).toMatchObject({ isError: true, output: "Refused: cwd must be inside the workspace." });
  });

  it.skipIf(!available && !required)("keeps writes inside the workspace under the sandbox", async ({ skip }) => {
    skip(ROSETTA, ROSETTA_NO_SECCOMP);
    expect(available).toBe(true);
    const result = await tool.run({ command: `echo escaped > ${outside}/escape.txt; echo inside > inside.txt` }, context());
    expect(existsSync(join(outside, "escape.txt"))).toBe(false);
    expect(readFileSync(join(ws, "inside.txt"), "utf8")).toBe("inside\n");
    expect(result.output).not.toContain("Sandbox: off");
  });

  // Task 3.9's Linux failure: `.mermaide/lock.json` was reported as the command's edit.
  it("reports the command's edits, not the sandbox's mount target for a missing lock.json", async ({ skip }) => {
    skip(ROSETTA, ROSETTA_WATCHER);
    const result = await guarded.run({ command: "echo made > made.txt" }, context());
    expect(result.editedFiles).toEqual(["made.txt"]);
    expect(result.output).toMatch(/\nChanged files: made\.txt$/);
    expect(existsSync(lockFile)).toBe(false);
    // The next call's window doesn't get the first one's removal either.
    expect((await guarded.run({ command: "echo again > again.txt" }, context())).editedFiles).toEqual(["again.txt"]);
  });

  it.skipIf(!available && !required)("still denies the command's own edits to the protected files", async ({ skip }) => {
    skip(ROSETTA, ROSETTA_NO_SECCOMP);
    expect(available).toBe(true);
    const result = await guarded.run({ command: "echo x > .mermaide/lock.json; echo y >> .mermaide/permissions.yaml; rm -f .mermaide/permissions.yaml; echo after > after.txt" }, context());
    expect(existsSync(lockFile)).toBe(false);
    expect(readFileSync(permissionsFile, "utf8")).toBe("version: 1\n");
    expect(result.editedFiles).toEqual(["after.txt"]);
  });

  it("still reports a real lock.json written while the command runs", async ({ skip }) => {
    skip(ROSETTA, ROSETTA_WATCHER);
    const running = guarded.run({ command: "sleep 1" }, context());
    await new Promise((resolve) => setTimeout(resolve, 400));
    // Another writer (4.2's lock.json writer, the user's editor) puts a real one in place.
    const next = join(base, "tmp", "lock.json.next");
    writeFileSync(next, '{"version":1}\n');
    renameSync(next, lockFile);
    const result = await running;
    expect(result.editedFiles).toEqual([".mermaide/lock.json"]);
    // The sandbox's cleanup left the real file alone.
    expect(readFileSync(lockFile, "utf8")).toBe('{"version":1}\n');
    rmSync(lockFile);
  });
});

describe("shell output and environment", () => {
  it("keeps the head and the tail of long output", () => {
    const buffer = new HeadTailBuffer(5, 5);
    buffer.push("0123456789");
    buffer.push("abcdefghij");
    expect(buffer.toString()).toBe("01234\n… [10 characters of output left out] …\nfghij");
  });

  it("removes escape sequences and carriage returns", () => {
    expect(plainText("\u001b[31mred\u001b[0m\r\nnext\u001b]0;title\u0007 line")).toBe("red\nnext line");
  });

  it.each([
    ["win32", "powershell.exe", 'echo "key=$env:MERMAIDE_SHELL_TEST_KEY"'],
    ["linux", "/bin/zsh", 'echo "key=${MERMAIDE_SHELL_TEST_KEY}"'],
  ] as const)("writes $env: references in the %s default shell's syntax, with the value only in the child's environment", async (platform, shell, line) => {
    // The sandbox records what would start, then refuses, so nothing runs (no PowerShell here).
    const started: { file: string; args: readonly string[]; env: Readonly<Record<string, string>> }[] = [];
    const recording = {
      wrap: (target: { file: string; args: readonly string[]; env: Readonly<Record<string, string>> }) => {
        started.push(target);
        return Promise.reject(new Error("recorded"));
      },
    };
    const args = { command: 'echo "key=$env:MERMAIDE_SHELL_TEST_KEY"' };
    const recorded = shellTool({ workspace: new Workspace(ws), sandbox: recording, profile: () => profileFromFloors(floors, { toolCaches: false }), secrets, shell: defaultShell({ posix: "user", platform, env: { SHELL: "/bin/zsh" } }), env: {} });
    expect(await recorded.run(args, context())).toEqual({ output: "Not run: the sandbox couldn't be set up (recorded).", isError: true });
    expect(started.map((target) => [target.file, ...target.args])).toEqual([[shell, "-c", line]]);
    expect(JSON.stringify(started[0]?.args)).not.toContain(SECRET);
    expect(started[0]?.env.MERMAIDE_SHELL_TEST_KEY).toBe(SECRET);
    // The call's arguments, which the transcript stores, keep the reference.
    expect(args).toEqual({ command: 'echo "key=$env:MERMAIDE_SHELL_TEST_KEY"' });
  });
  it("drops secret-looking and code-injecting variables", () => {
    const env = commandEnv({ PATH: "/bin", GITHUB_TOKEN: "t", AWS_SECRET_ACCESS_KEY: "s", DYLD_INSERT_LIBRARIES: "x", NODE_OPTIONS: "--require x", LANG: "C" });
    expect(Object.keys(env).sort()).toEqual(["GIT_PAGER", "GIT_TERMINAL_PROMPT", "LANG", "NO_COLOR", "PAGER", "PATH", "TERM"]);
  });
});
