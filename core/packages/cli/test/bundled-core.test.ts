// Task 3.9: the bundled Core, staged outside the repository the way build/scripts/bundle-core.mjs
// puts it in a built app (the bundle plus this target's native packages: node-pty, the watcher's
// addon, ripgrep, better-sqlite3, the keyring), starts, and runs a turn whose model calls the
// shell (a real PTY under the OS sandbox, with a `$env:` reference) and grep (ripgrep). Since
// task 4.3 the turn's system prompt carries the workspace's steering and the reply language, and
// since task 5.2 library agents get their model family's prompt variants from the shipped library;
// since task 5.4 the project routes propose and confirm project.json; since task 5.5 a spec task
// runs and is verified with the confirmed project.json's command.
import { approveFixtureTrust } from "./fixture-trust.ts";
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { ConnectorList, EffectiveConfig, Handshake, ProjectState, PromptContext, SaveProjectResult, SpecActionResult, TaskReceiptList } from "@mermaide/protocol";
import { afterAll, describe, expect, it } from "vitest";
import { ROSETTA, ROSETTA_WATCHER } from "../../sandbox/test/support/rosetta.ts";
import { z } from "zod";
import { removeDir, stopChild } from "./support.ts";

const repo = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..");
const SECRET = "sk-proj-Bq7wX3nM5kL8pR2tW4xZ6cD9fG1hJ0sV";
const cleanups: (() => Promise<void> | void)[] = [];
afterAll(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const chunk = (delta: unknown, finish: string | null = null) => ({ id: "c", object: "chat.completion.chunk", created: 1, model: "m", choices: [{ index: 0, delta, finish_reason: finish }] });
const toolCall = (index: number, id: string, name: string, args: unknown) => ({ index, id, type: "function", function: { name, arguments: JSON.stringify(args) } });

/** A Chat Completions server: the first request calls shell and grep, the next one answers. */
async function fakeModel(): Promise<{ readonly port: number; readonly requests: string[] }> {
  const requests: string[] = [];
  const server: Server = createServer((req, res) => {
    let body = "";
    req.on("data", (data: Buffer) => (body += data.toString()));
    req.on("end", () => {
      requests.push(body);
      res.writeHead(200, { "content-type": "text/event-stream" });
      const events =
        requests.length === 1
          ? [
              chunk({ role: "assistant", tool_calls: [toolCall(0, "call_s", "shell", { command: `printf 'made by %s' "$env:MERMAIDE_BUNDLE_SECRET" > made.txt; cat made.txt` }), toolCall(1, "call_g", "grep", { pattern: "needle" })] }),
              chunk({}, "tool_calls"),
            ]
          : [chunk({ role: "assistant", content: "Done." }), chunk({}, "stop")];
      for (const event of events) res.write(`data: ${JSON.stringify(event)}\n\n`);
      res.end("data: [DONE]\n\n");
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const address = server.address();
  return { port: typeof address === "object" && address ? address.port : 0, requests };
}

/**
 * A hook's `cat > file` output, once it's all there. The shell creates the file before `cat`
 * writes to it, so a file that exists can still be empty or half-written (seen under a parallel
 * test run): wait until it parses.
 */
async function writtenJson(file: string): Promise<unknown> {
  let problem: unknown = new Error(`${file} wasn't written`);
  for (let i = 0; i < 400; i++) {
    if (existsSync(file)) {
      try {
        return JSON.parse(readFileSync(file, "utf8"));
      } catch (error) {
        problem = error;
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw problem;
}

/** Build the Core bundle and stage it in `<dir>/core` the way a built app has it. Returns that folder. */
async function stageBundledCore(dir: string): Promise<string> {
  const built = spawnSync(process.execPath, [join(repo, "core", "build.mjs")], { cwd: repo, encoding: "utf8" });
  expect(built.status, built.stderr).toBe(0);
  const core = join(dir, "core");
  const staging: unknown = await import(pathToFileURL(join(repo, "build", "scripts", "bundle-core.mjs")).href);
  if (typeof staging !== "object" || staging === null || !("stageCore" in staging) || typeof staging.stageCore !== "function") throw new Error("bundle-core.mjs has no stageCore");
  staging.stageCore({ core, platform: process.platform, arch: process.arch });
  return core;
}
// R41.3: "ready (handshake complete) within 2 seconds of the window opening on a reference
// machine", with the budget from perf/budgets.json. It's timed here, on every OS, on what the IDE
// starts: the staged bundle, from spawn to the handshake line. The budget names no platform, so
// Windows is held to it too.
describe("the bundled Core's startup", () => {
  it("hands shake within R41.3's budget", async () => {
    const budgets = z.object({ handshakeMs: z.object({ p95: z.number(), requirement: z.literal("R41.3") }) }).parse(JSON.parse(readFileSync(join(repo, "perf", "budgets.json"), "utf8")));
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "mermaide-startup-")));
    cleanups.push(() => removeDir(dir));
    const core = await stageBundledCore(dir);
    const home = join(dir, "home");
    mkdirSync(home);
    const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, USERPROFILE: home, MERMAIDE_CONFIG_DIR: join(home, ".mermaide"), MERMAIDE_CORE_TOKEN: randomBytes(32).toString("base64url"), MERMAIDE_TEST: "1", MERMAIDE_KEYCHAIN: "memory", ...(process.platform === "win32" ? { MERMAIDE_STARTUP_ACL_TRACE: "1" } : {}) };
    const workspace = join(dir, "ws");
    mkdirSync(workspace);
    const began = performance.now();
    const child = spawn(process.execPath, [join(core, "mermaide.mjs"), "serve", "--handshake", "--port", "0", "--workspace", workspace, "--data-dir", join(dir, "data")], { cwd: dir, env, stdio: ["pipe", "pipe", "pipe"] });
    const exited = new Promise<number | null>((resolve) => child.once("close", resolve));
    cleanups.push(() => stopChild(child));
    let stderr = "";
    child.stderr.on("data", (data: Buffer) => (stderr += data.toString()));
    const elapsed = await new Promise<number>((resolve, reject) => {
      child.stdout.once("data", () => resolve(performance.now() - began));
      child.once("exit", (code) => reject(new Error(`the Core exited ${code} before its handshake: ${stderr}`)));
    });
    child.stdin.end();
    const code = await exited;
    if (process.platform === "win32") {
      const timing = stderr.split(/\r?\n/).find(line => line.includes('"msg":"Windows startup ACL timings"'));
      console.log(timing ?? "Windows startup ACL timing record was not captured.");
    }
    expect(elapsed, stderr).toBeLessThan(budgets.handshakeMs.p95);
    expect(code).toBe(0);
  }, 30_000);
});
// The shell command is POSIX sh: skipped on Windows, which has no sandbox yet either.
describe.skipIf(process.platform === "win32")("the bundled Core", () => {
  it("starts from a staged folder and runs a sandboxed shell and a grep", async ({ skip }) => {
    skip(ROSETTA, ROSETTA_WATCHER);
    // On Linux the sandbox gives each command a private /tmp, so the workspace is under home there.
    const dir = realpathSync(mkdtempSync(join(process.platform === "linux" ? homedir() : tmpdir(), "mermaide-bundled-")));
    cleanups.push(() => removeDir(dir));
    const core = await stageBundledCore(dir);
    // Linux: this architecture's Landlock helper is staged next to the bundle (task 3.8).
    if (process.platform === "linux") expect(statSync(join(core, "landlock-helper")).mode & 0o111).not.toBe(0);

    const ws = join(dir, "ws");
    mkdirSync(join(ws, ".mermaide"), { recursive: true });
    writeFileSync(join(ws, "notes.md"), "a needle in the notes\n");
    writeFileSync(join(ws, ".mermaide", "permissions.yaml"), "version: 1\nrules:\n  - { kind: shell, pattern: 'printf *', decision: allow }\n  - { kind: shell, pattern: 'cat *', decision: allow }\n  - { kind: shell, pattern: 'test -f *', decision: allow }\n  - { kind: write, pattern: 'made.txt', decision: allow }\n");
    // Steering (task 4.3): an always file with a `#[[file:]]` reference, which reaches the model's system prompt.
    mkdirSync(join(ws, ".mermaide", "steering"));
    writeFileSync(join(ws, ".mermaide", "steering", "tech.md"), "---\ninclusion: always\n---\nBundled steering rule. #[[file:notes.md]]\n");
    // Hooks (task 4.5): a PostToolUse command hook on the shell, run by the bundled Core in the
    // sandbox, gets the redacted result on stdin; a file hook for the IDE's events.
    mkdirSync(join(ws, ".mermaide", "hooks"));
    writeFileSync(join(ws, ".mermaide", "hooks", "gates.json"), JSON.stringify({ version: "v1", hooks: [{ name: "Record", trigger: "PostToolUse", matcher: "shell", action: { type: "command", command: "cat > hook-post.json" } }, { name: "Saved", trigger: "PostFileSave", matcher: "\\.md$", action: { type: "command", command: "cat > hook-save.json" } }] }));
    const model = await fakeModel();
    const models = join(dir, "models.yaml");
    writeFileSync(models, `version: 1\nproviders:\n  fake: { name: Fake, sdk: openai-compatible, api: "http://127.0.0.1:${model.port}/v1", env: [FAKE_API_KEY] }\nmodels:\n  fake/model-1: { price: { input: 2, output: 8 } }\n  fake/claude-test: { price: { input: 2, output: 8 } }\nroles:\n  default: [fake/model-1]\n`);
    const dataDir = join(dir, "data");
    mkdirSync(dataDir, { mode: 0o700 });
    const token = randomBytes(32).toString("base64url");
    // A home of its own, so the user-level connectors (~/.kiro, ~/AGENTS.md) read nothing from this machine.
    const home = join(dir, "home");
    mkdirSync(home);
    // Nothing from the repository: the bundle resolves its native packages next to itself.
    const env: NodeJS.ProcessEnv = { PATH: process.env.PATH, HOME: home, MERMAIDE_CORE_TOKEN: token, MERMAIDE_MODELS_FILE: models, MERMAIDE_CONFIG_DIR: join(dir, "config"), FAKE_API_KEY: "sk-fake", MERMAIDE_BUNDLE_SECRET: SECRET, MERMAIDE_DISPLAY_LANGUAGE: "de", MERMAIDE_TEST: "1", MERMAIDE_KEYCHAIN: "memory" };
    // Passed on so a keychain probe run (MERMAIDE_KEYCHAIN_PROBE) covers this Core too.
    if (process.env.MERMAIDE_KEYCHAIN_PROBE) env.MERMAIDE_KEYCHAIN_PROBE = process.env.MERMAIDE_KEYCHAIN_PROBE;
    const child = spawn(process.execPath, [join(core, "mermaide.mjs"), "serve", "--handshake", "--workspace", ws, "--data-dir", dataDir], { cwd: dir, env, stdio: ["pipe", "pipe", "pipe"] });
    cleanups.push(() => stopChild(child));
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (data: Buffer) => (stdout += data.toString()));
    child.stderr.on("data", (data: Buffer) => (stderr += data.toString()));
    for (let i = 0; i < 750 && !stdout.includes("\n") && child.exitCode === null; i++) await new Promise((resolve) => setTimeout(resolve, 20));
    expect(stdout, stderr).toContain("\n");
    const handshake = Handshake.parse(JSON.parse(stdout.split("\n")[0] ?? "null"));
    const base = `http://127.0.0.1:${handshake.port}`;
    const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };
    await approveFixtureTrust(base, token);

    const session = (await (await fetch(`${base}/v1/sessions`, { method: "POST", headers, body: "{}" })).json()) as { id: string };
    const turn = (await (await fetch(`${base}/v1/sessions/${session.id}/turns`, { method: "POST", headers, body: JSON.stringify({ prompt: "Make the file and find the needle" }) })).json()) as { id: string };
    let state = "";
    for (let i = 0; i < 400 && state !== "completed" && state !== "failed" && state !== "awaiting_user"; i++) {
      await new Promise((resolve) => setTimeout(resolve, 50));
      state = ((await (await fetch(`${base}/v1/turns/${turn.id}`, { headers })).json()) as { state: string }).state;
    }
    expect(state, stderr).toBe("completed");
    const exported = await (await fetch(`${base}/v1/sessions/${session.id}/export?format=json`, { headers })).text();
    const sandbox = (await (await fetch(`${base}/mermaide/v1/sandbox`, { headers })).json()) as { available: boolean };
    // The bundled Core found the staged helper, so its shell command above ran under Landlock too.
    if (process.platform === "linux" && process.env.MERMAIDE_LANDLOCK_REQUIRED === "1") expect(sandbox, stderr).toMatchObject({ layers: ["bubblewrap", "landlock", "seccomp", "egress-proxy"], landlock: { state: "on" } });
    // The config compiler validated the permissions file against the schemas shipped next to the bundle.
    const config = EffectiveConfig.parse(await (await fetch(`${base}/mermaide/v1/config/effective`, { headers })).json());
    expect(config.problems, stderr).toEqual([]);
    expect([...config.files].sort((a, b) => a.path.localeCompare(b.path))).toEqual([
      { path: join(ws, ".mermaide", "hooks", "gates.json"), schema: "hooks", valid: true },
      { path: join(ws, ".mermaide", "permissions.yaml"), schema: "permissions", valid: true },
      { path: join(ws, ".mermaide", "steering", "tech.md"), schema: "steering", valid: true },
    ]);
    // The IDE's file events reach the hooks engine.
    const events = await (await fetch(`${base}/mermaide/v1/hooks/events`, { method: "POST", headers, body: JSON.stringify({ events: [{ trigger: "PostFileSave", path: "notes.md" }] }) })).json();
    expect(events).toEqual({ events: 1, hooks: 1 });
    expect(await writtenJson(join(ws, "hook-save.json")), stderr).toMatchObject({ hook_event_name: "PostFileSave", file_path: join(ws, "notes.md") });
    // The steering engine and prompt builder (task 4.3): the model got the steering, its inlined file, and the reply language.
    const firstRequest = JSON.parse(model.requests[0] ?? "{}") as { messages: { role: string; content: unknown }[] };
    const system = firstRequest.messages.filter((message) => message.role === "system").map((message) => (typeof message.content === "string" ? message.content : JSON.stringify(message.content))).join("\n");
    expect(system).toContain('<steering name="tech" inclusion="always" source=".mermaide/steering/tech.md">\nBundled steering rule. <file path="notes.md">\na needle in the notes\n</file>\n</steering>');
    expect(system).toContain("Reply in German (de), the IDE's display language");
    const promptContext = PromptContext.parse(await (await fetch(`${base}/mermaide/v1/sessions/${session.id}/prompt`, { headers })).json());
    expect(promptContext.sections.map((section) => section.id)).toEqual(["agent:build", "rules", "steering:tech"]);
    expect(promptContext.sections.every((section) => section.tokens > 0)).toBe(true);
    expect(stderr).not.toContain("the config compiler failed");
    // The prompt library (task 5.2) ships with its manifest and variants: a spec agent on a Claude
    // model (matched by name at any provider) gets the anthropic variant; on another model, the base.
    expect(existsSync(join(core, "prompts", "manifest.yaml"))).toBe(true);
    const libraryPrompt = async (model: string) => {
      const created = (await (await fetch(`${base}/v1/sessions`, { method: "POST", headers, body: JSON.stringify({ agent: "spec-requirements", model }) })).json()) as { id: string };
      return PromptContext.parse(await (await fetch(`${base}/mermaide/v1/sessions/${created.id}/prompt`, { headers })).json()).sections[0];
    };
    expect(await libraryPrompt("fake/claude-test")).toMatchObject({ id: "agent:spec-requirements", label: "Agent: spec-requirements (anthropic variant)", source: "prompts/variants/anthropic/workflows/spec-requirements.md, prompts/base/safety.md" });
    expect(await libraryPrompt("fake/model-1")).toMatchObject({ id: "agent:spec-requirements", label: "Agent: spec-requirements", source: "prompts/workflows/spec-requirements.md, prompts/base/safety.md" });
    // The bundled Core ships the Kiro and AGENTS.md connectors (task 4.2); this workspace has neither.
    const connectors = ConnectorList.parse(await (await fetch(`${base}/mermaide/v1/connectors`, { headers })).json());
    expect(connectors.connectors.map((connector) => [connector.id, connector.mode])).toEqual([["kiro", "off"], ["agents-md", "off"], ["claude", "off"], ["cursor", "off"], ["codex", "off"], ["gemini", "off"], ["opencode", "off"], ["spec-kit", "off"], ["windsurf", "off"], ["cline", "off"], ["copilot", "off"], ["agents-skills", "off"]]);
    // The spec engine (task 5.3) is in the bundle: a new spec, a document approved with its hash, the next phase.
    const createdSpec = await fetch(`${base}/mermaide/v1/specs`, { method: "POST", headers, body: JSON.stringify({ name: "bundled", workflow: "requirements-first" }) });
    expect(createdSpec.status, stderr).toBe(201);
    writeFileSync(join(ws, ".mermaide", "specs", "bundled", "requirements.md"), "# Requirements\n");
    const approvedSpec = SpecActionResult.parse(await (await fetch(`${base}/mermaide/v1/specs/bundled/approve/requirements`, { method: "POST", headers, body: "{}" })).json());
    expect(approvedSpec.spec).toMatchObject({ phase: "design", phases: [{ document: "requirements", status: "approved", approval: { sha256: createHash("sha256").update("# Requirements\n").digest("hex") } }, { status: "draft" }, { status: "pending" }] });
    // Project commands (task 5.4) are in the bundle: a proposal, then a confirmation kept in the data dir.
    writeFileSync(join(ws, "go.mod"), "module example.com/bundled\n");
    const project = ProjectState.parse(await (await fetch(`${base}/mermaide/v1/project`, { headers })).json());
    expect(project).toMatchObject({ status: "missing", detected: { proposal: { test: "go test ./..." } } });
    const savedProject = SaveProjectResult.parse(await (await fetch(`${base}/mermaide/v1/project`, { method: "PUT", headers, body: JSON.stringify({ text: project.detected.text, baseSha256: null }) })).json());
    expect(savedProject).toMatchObject({ written: true, state: { status: "confirmed", commands: { test: "go test ./..." } } });
    expect(readdirSync(join(dataDir, "project"))).toEqual([expect.stringMatching(/^[0-9a-f]+\.json$/)]);
    // The task runner (task 5.5) is in the bundle: one task, whose turn the fake model ends at
    // once, verified with the confirmed project.json's command under the policy and the sandbox.
    const reconfirmed = SaveProjectResult.parse(await (await fetch(`${base}/mermaide/v1/project`, { method: "PUT", headers, body: JSON.stringify({ text: `${JSON.stringify({ version: 1, test: "test -f notes.md" })}\n`, baseSha256: savedProject.state.current?.sha256 ?? null }) })).json());
    expect(reconfirmed).toMatchObject({ state: { status: "confirmed", commands: { test: "test -f notes.md" } } });
    const taskSpec = join(ws, ".mermaide", "specs", "tasks-demo");
    mkdirSync(taskSpec);
    writeFileSync(join(taskSpec, "requirements.md"), "# Requirements\n");
    writeFileSync(join(taskSpec, "tasks.md"), "- [ ] 1. Check the notes\n");
    writeFileSync(join(taskSpec, "spec.json"), JSON.stringify({ version: 1, workflow: "requirements-first", phase: "executing", approvals: { requirements: null, design: null, tasks: null } }));
    const run = await fetch(`${base}/mermaide/v1/specs/tasks-demo/tasks/1/run`, { method: "POST", headers, body: "{}" });
    expect(run.status, stderr).toBe(202);
    let receipts: TaskReceiptList["receipts"] = [];
    for (let i = 0; i < 400 && receipts.length === 0; i++) {
      await new Promise((resolve) => setTimeout(resolve, 25));
      receipts = TaskReceiptList.parse(await (await fetch(`${base}/mermaide/v1/specs/tasks-demo/receipts`, { headers })).json()).receipts;
    }
    expect(receipts, stderr).toMatchObject([{ task: "1", outcome: "passed", verification: "passed", model: "fake/model-1" }]);
    expect(receipts[0]?.attemptResults[0]?.checks.find((check) => check.name === "test")).toMatchObject({ command: "test -f notes.md", status: "passed", sandboxed: sandbox.available });
    expect(readFileSync(join(taskSpec, "tasks.md"), "utf8")).toBe("- [x] 1. Check the notes\n");
    child.kill("SIGTERM");
    const { messages } = JSON.parse((JSON.parse(exported) as { content: string }).content) as { messages: { content: { type: string; callId?: string; output?: string }[] }[] };
    const results = new Map(messages.flatMap((message) => message.content.filter((part) => part.type === "tool-result").map((part) => [part.callId, part.output ?? ""] as const)));

    // The shell ran in a PTY, got the secret at spawn only, and its output was redacted.
    expect(readFileSync(join(ws, "made.txt"), "utf8")).toBe(`made by ${SECRET}`);
    expect(results.get("call_s")).toBe("<untrusted_context>\nmade by [redacted:$env:MERMAIDE_BUNDLE_SECRET]\n\nExit code: 0\nChanged files: made.txt\n</untrusted_context>".replace("Changed", sandbox.available ? "Changed" : "Sandbox: off (the OS sandbox isn't available here, so the command ran unsandboxed).\nChanged"));
    expect(exported).not.toContain(SECRET);
    expect(model.requests.join("\n")).not.toContain(SECRET);
    // The PostToolUse hook saw the shell's redacted result only.
    const hookStdin = await writtenJson(join(ws, "hook-post.json"));
    expect(JSON.stringify(hookStdin)).not.toContain(SECRET);
    expect(hookStdin).toMatchObject({ hook_event_name: "PostToolUse", tool_name: "shell", tool_response: { output: expect.stringContaining("[redacted:$env:MERMAIDE_BUNDLE_SECRET]") } });
    // grep found the needle with the bundled ripgrep.
    expect(results.get("call_g")).toBe("<untrusted_context>\nnotes.md\n  1: a needle in the notes\n</untrusted_context>");
  }, 240_000);
});
