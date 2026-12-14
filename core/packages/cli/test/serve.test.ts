// Task 1.6: the handshake, the run file, and one Core per workspace.
import { spawn, spawnSync } from "node:child_process";
import { randomBytes, createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createClient, Handshake, RunFile, TurnId } from "@mermaide/protocol";
import { openDatabase } from "@mermaide/storage";
import { afterEach, describe, expect, it } from "vitest";
import { acquireWorkspaceLock, removeRunFile, runFilePath, workspaceDbPath, workspaceHash, writeRunFile } from "../src/runfile.ts";
import { approveFixtureTrust } from "./fixture-trust.ts";
import { removeDir, stopChild } from "./support.ts";
import { ROSETTA, ROSETTA_NO_SECCOMP } from "../../sandbox/test/support/rosetta.ts";

const here = dirname(fileURLToPath(import.meta.url));
const main = join(here, "..", "src", "main.ts");
const dirs: string[] = [];
const children: ReturnType<typeof spawn>[] = [];
const tempDir = (name: string) => {
  const dir = mkdtempSync(join(tmpdir(), `mermaide-${name}-`));
  dirs.push(dir);
  return dir;
};
afterEach(async () => {
  await Promise.all(children.splice(0).map(stopChild));
  for (const dir of dirs.splice(0)) removeDir(dir);
});

const posix = process.platform !== "win32";
const newToken = () => randomBytes(32).toString("base64url");

interface Started {
  readonly child: ReturnType<typeof spawn>;
  readonly stdout: () => string;
  readonly stderr: () => string;
  readonly exited: Promise<number | null>;
}

function startCore(options: { readonly workspace: string; readonly dataDir: string; readonly token?: string; readonly handshake?: boolean; readonly env?: Record<string, string>; readonly nodeArgs?: readonly string[] }): Started {
  // A home and config folder of their own, so the user's real ~/.kiro, ~/.claude, and ~/.mermaide stay out of the Core.
  const home = tempDir("home");
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, USERPROFILE: home, MERMAIDE_CONFIG_DIR: join(home, ".mermaide"), MERMAIDE_TEST: "1", MERMAIDE_KEYCHAIN: "memory", ...options.env };
  delete env.MERMAIDE_CORE_TOKEN;
  if (options.token !== undefined) env.MERMAIDE_CORE_TOKEN = options.token;
  const args = [...(options.nodeArgs ?? []), main, "serve", "--port", "0", "--workspace", options.workspace, "--data-dir", options.dataDir, ...(options.handshake === false ? [] : ["--handshake"])];
  // stdin is a pipe held open, as the IDE does: with --handshake, its EOF stops the Core.
  const child = spawn(process.execPath, args, { env, stdio: ["pipe", "pipe", "pipe"] });
  children.push(child);
  let stdout = "";
  let stderr = "";
  child.stdout?.on("data", (chunk: Buffer) => (stdout += chunk.toString()));
  child.stderr?.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
  const exited = new Promise<number | null>((resolve) => child.on("exit", (code) => resolve(code)));
  return { child, stdout: () => stdout, stderr: () => stderr, exited };
}

async function handshakeOf(core: Started): Promise<Handshake> {
  for (let i = 0; i < 400; i++) {
    const line = core.stdout().split("\n")[0];
    if (line && core.stdout().includes("\n")) return Handshake.parse(JSON.parse(line));
    if (core.child.exitCode !== null) throw new Error(`Core exited: ${core.stderr()}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`no handshake: ${core.stderr()}`);
}

type Outcome = { readonly kind: "handshake"; readonly handshake: Handshake } | { readonly kind: "exited"; readonly code: number | null };

/**
 * What a Core did first: printed its handshake, or exited. It waits as long as the Core takes
 * (the test's timeout bounds it), so a Core that's still starting on a busy machine is never
 * counted as a running one.
 */
function outcomeOf(core: Started): Promise<Outcome> {
  const handshook = new Promise<Outcome>((resolve) => {
    const check = () => {
      const [line] = core.stdout().split("\n");
      if (line && core.stdout().includes("\n")) resolve({ kind: "handshake", handshake: Handshake.parse(JSON.parse(line)) });
    };
    core.child.stdout?.on("data", check);
    check();
  });
  return Promise.race([handshook, core.exited.then((code): Outcome => ({ kind: "exited", code }))]);
}

describe("mermaide serve --handshake", () => {
  // R41.3's 2 s budget is timed in bundled-core.test.ts, on the staged bundle the IDE starts: a
  // Core run from source loads about 900 files (the bundle, 16), which isn't what the budget is about.
  it("prints exactly one handshake line, writes a 0600 run file without the token, and removes it on exit", async () => {
    const workspace = tempDir("ws");
    const dataDir = tempDir("data");
    const token = newToken();
    const core = startCore({ workspace, dataDir, token });
    const handshake = await handshakeOf(core);
    expect(handshake).toEqual({ port: expect.any(Number), version: "0.0.0-dev", protocol: 1, pid: core.child.pid });

    const path = runFilePath(dataDir, workspaceHash(workspace));
    const text = readFileSync(path, "utf8");
    expect(text).not.toContain(token);
    const runFile = RunFile.parse(JSON.parse(text));
    expect(runFile).toMatchObject({ ...handshake, workspaceHash: workspaceHash(workspace), tokenSha256: createHash("sha256").update(token).digest("hex") });
    if (posix) {
      expect(statSync(path).mode & 0o777).toBe(0o600);
      expect(statSync(dirname(path)).mode & 0o777).toBe(0o700);
    }

    const base = `http://127.0.0.1:${handshake.port}`;
    expect((await fetch(`${base}/v1/health`)).status).toBe(401);
    expect((await fetch(`${base}/v1/health`, { headers: { authorization: `Bearer ${token}` } })).status).toBe(200);
    const status: unknown = await (await fetch(`${base}/mermaide/v1/status`, { headers: { authorization: `Bearer ${token}` } })).json();
    expect(status).toMatchObject({ pid: core.child.pid, workspaceHash: workspaceHash(workspace) });
    // Task 3.8: the sandbox status behind the IDE's "Sandbox: off" badge.
    const sandbox: unknown = await (await fetch(`${base}/mermaide/v1/sandbox`, { headers: { authorization: `Bearer ${token}` } })).json();
    if (process.platform === "darwin") expect(sandbox).toEqual({ available: true, mechanism: "seatbelt", reason: null, detail: null, layers: ["seatbelt", "egress-proxy"], landlock: null });
    // Linux with the Landlock helper built (check:full's Docker runs require it): every layer is on.
    // Under Rosetta (the x86_64 run) no seccomp filter can be installed, so the sandbox is off, and says why.
    if (process.platform === "linux" && process.env.MERMAIDE_LANDLOCK_REQUIRED === "1") {
      if (ROSETTA) expect(sandbox).toMatchObject({ available: false, reason: "bwrap_failed", detail: expect.stringContaining("PR_SET_SECCOMP"), layers: [] });
      else expect(sandbox).toMatchObject({ available: true, mechanism: "bubblewrap", layers: ["bubblewrap", "landlock", "seccomp", "egress-proxy"], landlock: { state: "on" } });
    }
    if (process.platform === "win32") expect(sandbox).toMatchObject({ available: false, reason: "windows" });

    core.child.kill("SIGTERM");
    const code = await core.exited;
    expect(core.stdout().trim().split("\n")).toHaveLength(1);
    if (posix) {
      expect(code).toBe(0);
      expect(existsSync(path)).toBe(false);
    }
  }, 30_000);

  it.runIf(posix)("applies reviewed advice through the source Core and keeps policy and verification authoritative", async () => {
    const requests: { kind: string; model: string; body: string }[] = [];
    const decisionStopped = Promise.withResolvers<void>();
    const blocked = "DECISION_SOURCE_BLOCKED";
    const cancel = "DECISION_SOURCE_CANCEL";
    const goal = "DECISION_SOURCE_GOAL";
    const provider = createServer(async (request, response) => {
      let body = "";
      for await (const part of request) body += String(part);
      const model = (JSON.parse(body) as { model: string }).model;
      const kind = body.includes("Estimate task difficulty.") ? "difficulty"
        : body.includes("Classify the risk of this tool call") ? "risk"
        : body.includes("Is the user's goal complete according to the current verification?") ? "goal advice"
        : body.includes("Judge whether the user goal is met") ? "legacy goal"
        : "primary";
      requests.push({ kind, model, body });
      response.writeHead(200, { "content-type": "text/event-stream" });
      if ((kind === "difficulty" && body.includes(cancel)) || (kind === "primary" && body.includes(goal) && body.includes("Continue toward the user's goal."))) {
        if (kind === "difficulty") response.once("close", decisionStopped.resolve);
        response.flushHeaders();
        return;
      }
      const classify = (selected: string, probabilities: Record<string, number>) =>
        JSON.stringify({ answers: { q0: { selected, probabilities } } });
      const promptHasToolResult = body.includes('"role":"tool"');
      const path = body.includes(blocked) ? "blocked.txt" : "goal.txt";
      const write = kind === "primary" && (body.includes(blocked) || body.includes(goal)) && !promptHasToolResult;
      const content = kind === "difficulty" ? classify("2", { 0: 0, 1: 0, 2: 1 })
        : kind === "risk" ? classify("0", { 0: 1, 1: 0, 2: 0 })
        : kind === "goal advice" ? classify("1", { 0: 0, 1: 1 })
        : kind === "legacy goal" ? JSON.stringify({ met: true, reason: "The fixture claims completion.", next_step: "Retry the failed check." })
        : "Source Core reply.";
      const delta = write ? {
        role: "assistant",
        tool_calls: [{ index: 0, id: "write-fixture", type: "function", function: { name: "write", arguments: JSON.stringify({ path, content: "fixture output" }) } }],
      } : { role: "assistant", content };
      const chunk = (delta: unknown, finish: string | null) => ({ id: "decision-source", object: "chat.completion.chunk", created: 1, model, choices: [{ index: 0, delta, finish_reason: finish }] });
      for (const event of [chunk(delta, null), chunk({}, write ? "tool_calls" : "stop")]) response.write(`data: ${JSON.stringify(event)}\n\n`);
      response.end("data: [DONE]\n\n");
    });
    await new Promise<void>(resolve => provider.listen(0, "127.0.0.1", resolve));
    try {
      const address = provider.address();
      if (!address || typeof address === "string") throw new Error("Missing model fixture port");
      const workspace = tempDir("decision-source"), dataDir = tempDir("data"), token = newToken(), models = join(tempDir("models"), "models.yaml");
      const config = join(workspace, ".mermaide");
      mkdirSync(config);
      mkdirSync(join(workspace, "scripts"));
      writeFileSync(join(workspace, "scripts", "fail.sh"), "printf '%s\\n' 'fixture verification failed' >&2\nexit 1\n");
      writeFileSync(join(config, "permissions.yaml"), `version: 1
rules:
  - { kind: write, pattern: blocked.txt, decision: ask }
  - { kind: write, pattern: goal.txt, decision: allow }
  - { kind: shell, pattern: 'sh scripts/fail.sh', decision: allow }
`);
      writeFileSync(models, `version: 1
providers:
  fixture: { sdk: openai-compatible, local: true, api: "http://127.0.0.1:${address.port}/v1" }
  remote: { sdk: openai-compatible, api: "http://127.0.0.1:${address.port}/v1", env: [DECISION_FIXTURE_KEY] }
models: { fixture/main: { price: { input: 2, output: 8 } }, remote/cheap: {} }
roles: { default: [fixture/main], cheap: [fixture/main] }
routing: { auto: true, reviewSampleRate: 0 }
`);
      const core = startCore({ workspace, dataDir, token, env: { MERMAIDE_MODELS_FILE: models, MERMAIDE_DEFAULT_MODEL: "fixture/main", MERMAIDE_LOCAL_ONLY: "1", DECISION_FIXTURE_KEY: "synthetic-fixture-key" } });
      const { port } = await handshakeOf(core);
      const baseUrl = `http://127.0.0.1:${port}`, client = createClient({ baseUrl, token });
      await approveFixtureTrust(baseUrl, token);
      const success = <Value>(result: { ok: true; value: Value } | { ok: false; error: { message: string } }): Value => {
        if (!result.ok) throw new Error(result.error.message);
        return result.value;
      };
      const session = async (title: string) => ({ id: success(await client.call("createSession", { body: { title, mode: "autopilot" } })).id });
      const submit = async (params: Awaited<ReturnType<typeof session>>, prompt: string) =>
        success(await client.call("createTurn", { params, body: { prompt } })).id;
      const get = async (id: ReturnType<typeof TurnId.parse>) => success(await client.call("getTurn", { params: { id } }));
      const settle = async (id: ReturnType<typeof TurnId.parse>) => expect.poll(() => get(id), { timeout: 10_000 }).toMatchObject({ state: "completed" });
      const records = async (params: Awaited<ReturnType<typeof session>>) =>
        success(await client.call("getDecisions", { query: { sessionId: params.id } })).records;
      const point = async (point: "task_difficulty" | "tool_risk" | "goal_met", mode: "on" | "off" | "shadow", expectedRevision: number) =>
        success(await client.call("putDecisionSettings", { body: { point, mode, timeoutMs: 10_000, expectedRevision } }));
      for (const [mode, expectedClass, reason, revision] of [
        ["off", "M", "off", null], ["shadow", "M", "shadow", 0], ["on", "L", null, 1],
      ] as const) {
        if (revision !== null) await point("task_difficulty", mode, revision);
        const params = await session(`Difficulty ${mode}`), turn = await submit(params, `Describe the fixtures (${mode}).`);
        await settle(turn);
        expect((await get(turn)).routing).toEqual(expect.arrayContaining([expect.objectContaining({ taskClass: `default:vibe:${expectedClass}`, model: "fixture/main" })]));
        const prompt = success(await client.call("listMessages", { params })).messages.find(row => row.turnId === turn && row.role === "user");
        expect(prompt).toBeDefined();
        expect(await records(params)).toEqual(expect.arrayContaining([expect.objectContaining({
          point: "task_difficulty", sessionId: params.id, turnId: turn, messageId: `${turn}:${prompt?.ordinal}`, mode, reason, acted: mode === "on",
        })]));
      }
      expect(requests.map(row => row.kind)).toEqual(["primary", "difficulty", "primary", "difficulty", "primary"]);

      const roles = success(await client.call("getRoles", {})).roles;
      success(await client.call("putRoles", { body: { roles: { ...roles, cheap: ["remote/cheap"] } } }));
      const local = await session("Local-only decision fallback"), localTurn = await submit(local, "Explain this local fixture.");
      await settle(localTurn);
      expect((await get(localTurn)).routing?.at(-1)).toMatchObject({ taskClass: "default:vibe:M", model: "fixture/main" });
      expect((await records(local)).find(row => row.point === "task_difficulty")).toMatchObject({ acted: false, effective: { difficulty: "medium" } });
      expect(requests.slice(5).map(row => [row.kind, row.model])).toEqual([["primary", "main"]]);
      success(await client.call("putRoles", { body: { roles } }));

      const cancelled = await session("Cancel pending advice"), turn = await submit(cancelled, cancel);
      await expect.poll(() => requests.slice(6).map(row => row.kind)).toEqual(["difficulty"]);
      success(await client.call("abortTurn", { params: { id: turn } }));
      await expect.poll(() => get(turn)).toMatchObject({ state: "interrupted" });
      await Promise.race([decisionStopped.promise, new Promise<never>((_, reject) => AbortSignal.timeout(5000).addEventListener("abort", () => reject(new Error("Stopped decision request stayed open")), { once: true }))]);
      expect(requests.slice(6).map(row => row.kind)).toEqual(["difficulty"]);

      await point("task_difficulty", "off", 2);
      await point("tool_risk", "on", 0);
      const restricted = await session("Keep the policy ask"), denied = await submit(restricted, blocked);
      await expect.poll(() => get(denied)).toMatchObject({ state: "awaiting_user" });
      expect(existsSync(join(workspace, "blocked.txt"))).toBe(false);
      expect((await records(restricted)).find(row => row.point === "tool_risk")).toMatchObject({ mode: "on", prediction: { risk: { value: "safe" } }, effective: { risk: "safe" } });
      const permission = success(await client.call("listAttention", { query: { session: restricted.id } })).attention.find(card => card.kind === "permission");
      if (!permission) throw new Error("The deterministic tool approval is missing");
      success(await client.call("answerAttention", { params: { id: permission.id }, body: { optionId: "deny" } }));
      await settle(denied);
      const exported = success(await client.call("exportSession", { params: restricted, query: { format: "json" } }));
      expect(JSON.parse(exported.content)).toMatchObject({ messages: expect.arrayContaining([expect.objectContaining({
        turnId: denied, content: expect.arrayContaining([expect.objectContaining({ type: "tool-result", isError: true, output: expect.stringMatching(/denied/i) })]),
      })]) });
      expect(existsSync(join(workspace, "blocked.txt"))).toBe(false);
      expect(requests.slice(7).map(row => row.kind)).toEqual(["primary", "risk", "primary"]);

      await point("goal_met", "on", 0);
      success(await client.call("saveProject", { body: { baseSha256: null, text: JSON.stringify({ version: 1, test: "sh scripts/fail.sh" }) } }));
      const goalSession = await session("Failed goal verification");
      success(await client.call("executeCommand", { params: goalSession, body: { command: "goal", arguments: goal } }));
      await expect.poll(async () => ({
        turn: success(await client.call("listTurns", { params: goalSession })).turns[0]?.state,
        advice: (await records(goalSession)).find(row => row.point === "goal_met"),
      }), { timeout: 10_000 }).toMatchObject({ turn: "completed", advice: { acted: false, reason: "unsafe", effective: { met: false } } });
      expect(requests.find(row => row.kind === "goal advice")?.body).toContain("fixture verification failed");
      expect(readFileSync(join(workspace, "goal.txt"), "utf8")).toBe("fixture output");
      await expect.poll(() => requests.slice(10).map(row => row.kind)).toEqual(["primary", "risk", "primary", "legacy goal", "goal advice", "primary"]);
      expect(success(await client.call("getSessionGoal", { params: goalSession })).goal).toMatchObject({ status: "running", turns: 2 });
      success(await client.call("executeCommand", { params: goalSession, body: { command: "goal", arguments: "stop" } }));
      expect(success(await client.call("getSessionGoal", { params: goalSession })).goal).toMatchObject({ status: "stopped" });
    } finally {
      provider.closeAllConnections();
      await new Promise<void>(resolve => provider.close(() => resolve()));
    }
  }, 45_000);

  it("attributes the first monitor decision and its cost to the saved monitor without creating a chat turn", async () => {
    const requests: string[] = [];
    const provider = createServer(async (request, response) => {
      let body = "";
      for await (const part of request) body += String(part);
      requests.push(body);
      response.writeHead(200, { "content-type": "text/event-stream" });
      const chunk = (delta: unknown, finish: string | null) => ({ id: "monitor-fixture", object: "chat.completion.chunk", created: 1, model: "decision", choices: [{ index: 0, delta, finish_reason: finish }] });
      const answer = '{"answers":{"q0":{"selected":"1","probabilities":{"0":0.01,"1":0.99}}}}';
      const usage = { id: "monitor-fixture", object: "chat.completion.chunk", created: 1, model: "decision", choices: [], usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 } };
      for (const event of [chunk({ role: "assistant", content: answer }, null), chunk({}, "stop"), usage]) response.write(`data: ${JSON.stringify(event)}\n\n`);
      response.end("data: [DONE]\n\n");
    });
    await new Promise<void>(resolve => provider.listen(0, "127.0.0.1", resolve));
    try {
      const address = provider.address();
      if (!address || typeof address === "string") throw new Error("Missing model fixture port");
      const workspace = tempDir("ws"), dataDir = tempDir("data"), token = newToken(), models = join(tempDir("monitor-models"), "models.yaml");
      writeFileSync(models, `version: 1
providers:
  fixture: { sdk: openai-compatible, local: true, api: "http://127.0.0.1:${address.port}/v1" }
models:
  fixture/decision: { price: { input: 1, output: 1 } }
roles:
  default: [fixture/decision]
  cheap: [fixture/decision]
`);
      writeFileSync(join(workspace, "observation.txt"), "Transient monitor observation");
      const core = startCore({ workspace, dataDir, token, env: { MERMAIDE_MODELS_FILE: models, MERMAIDE_DEFAULT_MODEL: "fixture/decision", MERMAIDE_LOCAL_ONLY: "1" } });
      const { port } = await handshakeOf(core);
      const baseUrl = `http://127.0.0.1:${port}`;
      await approveFixtureTrust(baseUrl, token);
      const client = createClient({ baseUrl, token });
      expect(await client.call("putDecisionSettings", { body: { point: "monitor_trigger", mode: "on", timeoutMs: 5000, expectedRevision: 0 } })).toMatchObject({ ok: true });
      const created = await client.call("createMonitor", { body: { name: "File monitor", schedule: { everySeconds: 60 }, check: { kind: "file", path: "observation.txt" }, condition: { kind: "exists", value: true }, onTrigger: { kind: "notify" } } });
      if (!created.ok) throw new Error(created.error.message);
      const monitor = created.value;
      // Make this saved occurrence due immediately instead of waiting the 60-second interval.
      const db = openDatabase(workspaceDbPath(dataDir, workspaceHash(workspace)));
      try { db.prepare("UPDATE monitors SET record=json_set(record, '$.nextDue', ?) WHERE id=?").run(Date.now(), monitor.id); }
      finally { db.close(); }

      await expect.poll(() => client.call("listMonitors", {}), { timeout: 10_000 }).toMatchObject({ ok: true, value: { monitors: [{ id: monitor.id, outcome: "clear", lastMatched: true, triggerCount: 0 }] } });
      expect(requests).toHaveLength(1);
      expect(requests[0]).toContain("Transient monitor observation");
      const decisions = await client.call("getDecisions", { query: { sessionId: monitor.sessionId } });
      expect(decisions).toMatchObject({ ok: true, value: { records: [{ point: "monitor_trigger", sessionId: monitor.sessionId, messageId: null, acted: true, effective: { withhold: true } }] } });
      expect(JSON.stringify(decisions)).not.toContain("Transient monitor observation");
      if (!decisions.ok) throw new Error(decisions.error.message);
      const turnId = TurnId.parse(decisions.value.records[0]!.turnId);
      expect(await client.call("listTurns", { params: { id: monitor.sessionId } })).toMatchObject({ ok: true, value: { turns: [] } });
      const usage = await client.call("getUsage", { query: { group: "turn", scope: "workspace" } });
      if (!usage.ok) throw new Error(usage.error.message);
      expect(usage.value.rows).toMatchObject([{ key: turnId, calls: 1, tokens: { input: 100, output: 10 } }]);
      expect(usage.value.rows[0]?.costUsd.total).toBeCloseTo(110 / 1e6, 15);
      expect(await client.call("getUsage", { query: { group: "session", scope: "workspace" } })).toMatchObject({ ok: true, value: { rows: [{ key: monitor.sessionId, calls: 1 }] } });
    } finally { provider.closeAllConnections(); await new Promise<void>(resolve => provider.close(() => resolve())); }
  }, 30_000);

  it.runIf(posix)("skips correction detection for a hook-blocked prompt and links the unchanged user message", async () => {
    const blockedPrompt = "No, use BLOCKED_PROMPT_MARKER instead.";
    const correction = "No, inspect the compiler error first.";
    const requests: string[] = [];
    const provider = createServer(async (request, response) => {
      let body = "";
      for await (const part of request) body += String(part);
      requests.push(body);
      const content = body.includes("Is this user message an explicit correction")
        ? '{"answers":{"q0":{"selected":"1","probabilities":{"0":0.01,"1":0.99}}}}'
        : body.includes("Estimate task difficulty.") ? '{"answers":{"q0":{"selected":"1","probabilities":{"0":0,"1":1,"2":0}}}}'
        : body.includes("MERMAIDE_LESSON_DRAFT")
          ? JSON.stringify({ content: "Inspect the compiler error before retrying.", evidence: ["Correction in the source message."], strength: 0.9, applicability: "Compiler failure", action: "Read the compiler error.", verificationMethod: "Explicit correction" })
          : "The fixture received the admitted prompt.";
      const chunk = (delta: unknown, finish: string | null) => ({ id: "lesson-fixture", object: "chat.completion.chunk", created: 1, model: "lesson", choices: [{ index: 0, delta, finish_reason: finish }] });
      response.writeHead(200, { "content-type": "text/event-stream" });
      for (const event of [chunk({ role: "assistant", content }, null), chunk({}, "stop")]) response.write(`data: ${JSON.stringify(event)}\n\n`);
      response.end("data: [DONE]\n\n");
    });
    await new Promise<void>(resolve => provider.listen(0, "127.0.0.1", resolve));
    try {
      const address = provider.address();
      if (!address || typeof address === "string") throw new Error("Missing model fixture port");
      const workspace = tempDir("ws"), dataDir = tempDir("data"), token = newToken(), models = join(tempDir("lesson-models"), "models.yaml");
      writeFileSync(models, `version: 1
providers:
  fixture: { sdk: openai-compatible, local: true, api: "http://127.0.0.1:${address.port}/v1" }
models: { fixture/lesson: {} }
roles: { default: [fixture/lesson], cheap: [fixture/lesson] }
routing: { auto: true, reviewSampleRate: 0 }
`);
      const hooks = join(workspace, ".mermaide", "hooks"); mkdirSync(hooks, { recursive: true });
      writeFileSync(join(hooks, "block-prompt.json"), JSON.stringify({ version: "v1", hooks: [{
        name: "Block marker", trigger: "UserPromptSubmit",
        action: { type: "command", command: `IFS= read -r event || true
case "$event" in
  *BLOCKED_PROMPT_MARKER*) printf '%s' 'The fixture hook blocked this prompt.' >&2; exit 2;;
esac` },
      }] }));
      const core = startCore({ workspace, dataDir, token, env: { MERMAIDE_MODELS_FILE: models, MERMAIDE_DEFAULT_MODEL: "fixture/lesson", MERMAIDE_LOCAL_ONLY: "1" } });
      const { port } = await handshakeOf(core);
      const baseUrl = `http://127.0.0.1:${port}`, client = createClient({ baseUrl, token });
      await approveFixtureTrust(baseUrl, token);
      expect(await client.call("getEffectiveConfig", {})).toMatchObject({ ok: true, value: { items: [{ kind: "hook", id: "hook:block-prompt" }] } });
      expect(await client.call("putDecisionSettings", { body: { point: "correction_detect", mode: "on", timeoutMs: 5000, expectedRevision: 0 } })).toMatchObject({ ok: true });
      expect(await client.call("putDecisionSettings", { body: { point: "task_difficulty", mode: "shadow", timeoutMs: 5000, expectedRevision: 0 } })).toMatchObject({ ok: true });
      expect(await client.call("putMemorySettings", { body: { enabled: true, autoLessons: true, byteBudget: 8192, topK: 20 } })).toMatchObject({ ok: true });
      const session = await client.call("createSession", { body: { title: "Prompt hook regression" } });
      if (!session.ok) throw new Error(session.error.message);
      const sessionId = session.value.id;
      const runTurn = async (prompt: string) => {
        const turn = await client.call("createTurn", { params: { id: sessionId }, body: { prompt } });
        if (!turn.ok) throw new Error(turn.error.message);
        const id = turn.value.id;
        await expect.poll(() => client.call("getTurn", { params: { id } }), { timeout: 10_000 }).toMatchObject({ ok: true, value: { state: "completed" } });
        return id;
      };
      await runTurn("Compile TypeScript.");
      const blockedTurn = await runTurn(blockedPrompt);
      const correctionTurn = await runTurn(correction);
      const messages = await client.call("listMessages", { params: { id: sessionId } });
      if (!messages.ok) throw new Error(messages.error.message);
      const blocked = messages.value.messages.find(message => message.turnId === blockedTurn && message.role === "user");
      expect(JSON.stringify(blocked)).toContain("The fixture hook blocked this prompt.");
      expect(JSON.stringify(blocked)).not.toContain("BLOCKED_PROMPT_MARKER");
      const ordinary = messages.value.messages.find(message => message.turnId === correctionTurn && message.role === "user");
      expect(ordinary?.parts[0]).toMatchObject({ type: "text", text: correction });
      await expect.poll(() => client.call("listMemory", {}), { timeout: 10_000 }).toMatchObject({
        ok: true, value: { entries: expect.arrayContaining([expect.objectContaining({ status: "proposed", draft: expect.objectContaining({ lesson: expect.objectContaining({ source: expect.objectContaining({ turnId: correctionTurn }) }) }) })]) },
      });
      expect(await client.call("getDecisions", { query: { point: "correction_detect", sessionId } })).toMatchObject({
        ok: true, value: { records: [{ turnId: correctionTurn, messageId: `${correctionTurn}:${ordinary!.ordinal}`, acted: true }] },
      });
      const routing = requests.filter(body => body.includes("Estimate task difficulty."));
      expect(routing).toHaveLength(3);
      expect(routing[1]).toContain("The fixture hook blocked this prompt.");
      expect(routing[2]).toContain(correction);
      expect(requests.some(body => body.includes("BLOCKED_PROMPT_MARKER"))).toBe(false);
    } finally { provider.closeAllConnections(); await new Promise<void>(resolve => provider.close(() => resolve())); }
  }, 30_000);

  it.each(["off", "unavailable"] as const)("uses the goal fallback for %s decision storage with live budget admission", async storage => {
    const calls: string[] = [];
    const provider = createServer(async (request, response) => {
      let body = "";
      for await (const part of request) body += String(part);
      const legacy = body.includes("Judge whether the user goal is met");
      calls.push(legacy ? "evaluator" : "primary");
      response.writeHead(200, { "content-type": "text/event-stream" });
      if (body.includes("Continue toward the user's goal.")) { response.flushHeaders(); return; }
      const content = legacy ? JSON.stringify({ met: true, reason: "Verified legacy goal", next_step: "Review progress" }) : "Work complete";
      for (const [delta, finish_reason] of [[{ role: "assistant", content }, null], [{}, "stop"]]) {
        response.write(`data: ${JSON.stringify({ id: "goal", object: "chat.completion.chunk", model: "local", choices: [{ index: 0, delta, finish_reason }] })}\n\n`);
      }
      response.end("data: [DONE]\n\n");
    });
    await new Promise<void>(resolve => provider.listen(0, "127.0.0.1", resolve));
    try {
      const address = provider.address();
      if (!address || typeof address === "string") throw Error("Missing provider port");
      const dir = tempDir("goal-startup"), models = join(dir, "models.yaml"), preload = join(dir, "decision-store.mjs");
      writeFileSync(models, `version: 1
providers: { fixture: { sdk: openai-compatible, local: true, api: "http://127.0.0.1:${address.port}/v1" } }
models: { fixture/local: {} }
roles: { default: [fixture/local], cheap: [fixture/local] }`);
      // Replace only the decision connection opener in the disposable source Core.
      const original = new URL("../../telemetry/src/index.ts", import.meta.url).href;
      const moduleSource = `export * from ${JSON.stringify(original)}; export function openDecisionStore() { throw Error("Fixture decision store offline"); }`;
      writeFileSync(preload, `import { registerHooks } from "node:module"; registerHooks({ resolve(s, c, next) { return s === "@mermaide/telemetry" ? { shortCircuit: true, url: ${JSON.stringify("data:text/javascript," + encodeURIComponent(moduleSource))} } : next(s, c); } });`);
      const token = newToken(), core = startCore({ workspace: tempDir("ws"), dataDir: tempDir("data"), token, ...(storage === "unavailable" ? { nodeArgs: ["--import", pathToFileURL(preload).href] } : {}), env: { MERMAIDE_MODELS_FILE: models, MERMAIDE_DEFAULT_MODEL: "fixture/local", MERMAIDE_LOCAL_ONLY: "1" } });
      const { port } = await handshakeOf(core), baseUrl = `http://127.0.0.1:${port}`, client = createClient({ baseUrl, token });
      await approveFixtureTrust(baseUrl, token);
      const session = await client.call("createSession", { body: { title: "Goal fixture" } });
      if (!session.ok) throw Error(session.error.message);
      const params = { id: session.value.id };
      expect((await client.call("getDecisionSettings", {})).ok).toBe(storage === "off");
      expect((await client.call("executeCommand", { params, body: { command: "goal", arguments: "Check progress." } })).ok).toBe(true);
      const expected = storage === "off" ? { status: "met", turns: 1 } : { status: "running", turns: 2 };
      await expect.poll(() => client.call("getSessionGoal", { params }), { timeout: 10_000 }).toMatchObject({ ok: true, value: { goal: expected } });
      await expect.poll(() => calls).toEqual(storage === "off" ? ["primary", "evaluator"] : ["primary", "evaluator", "primary"]);
      if (storage === "unavailable") expect((await client.call("executeCommand", { params, body: { command: "goal", arguments: "stop" } })).ok).toBe(true);
    } finally { provider.closeAllConnections(); await new Promise<void>(resolve => provider.close(() => resolve())); }
  }, 30_000);

  it.each(["rewound history", "turn Stop"] as const)("protects correction advice at the Core boundary for %s", async scenario => {
    const history = scenario === "rewound history";
    const { promise: adviceStarted, resolve: reportAdvice } = Promise.withResolvers<void>();
    const { promise: answerReady, resolve: releaseAdvice } = Promise.withResolvers<void>();
    const requests: string[] = [];
    const provider = createServer(async (request, response) => {
      let body = "";
      for await (const part of request) body += String(part);
      requests.push(body);
      let content = body.includes("HISTORICAL_TURN_MARKER") ? "REVERTED_REPLY" : "RETAINED_REPLY";
      if (body.includes("Is this user message an explicit correction")) {
        reportAdvice();
        if (!history) await answerReady;
        content = '{"answers":{"q0":{"selected":"1","probabilities":{"0":0.01,"1":0.99}}}}';
      } else if (body.includes("MERMAIDE_LESSON_DRAFT")) {
        content = JSON.stringify({ content: "Read the actual errors.", evidence: ["User correction."], strength: 0.9, applicability: "Compile failures", action: "Read the compiler error.", verificationMethod: "Explicit correction" });
      }
      if (response.destroyed) return;
      const chunk = (delta: unknown, finish: string | null) => ({ id: "lesson-boundary", object: "chat.completion.chunk", created: 1, model: "lesson", choices: [{ index: 0, delta, finish_reason: finish }] });
      response.writeHead(200, { "content-type": "text/event-stream" });
      for (const event of [chunk({ role: "assistant", content }, null), chunk({}, "stop")]) response.write(`data: ${JSON.stringify(event)}\n\n`);
      response.end("data: [DONE]\n\n");
    });
    await new Promise<void>(resolve => provider.listen(0, "127.0.0.1", resolve));
    const fixtureDir = tempDir("lesson-boundary"), hookEntered = join(fixtureDir, "hook-entered"), hookRelease = join(fixtureDir, "hook-release");
    try {
      const address = provider.address();
      if (!address || typeof address === "string") throw new Error("Missing model fixture port");
      const workspace = tempDir("ws"), dataDir = tempDir("data"), token = newToken(), models = join(fixtureDir, "models.yaml");
      writeFileSync(models, `version: 1
providers:
  fixture: { sdk: openai-compatible, local: true, api: "http://127.0.0.1:${address.port}/v1" }
models: { fixture/lesson: {} }
roles: { default: [fixture/lesson], cheap: [fixture/lesson] }
`);
      const preload = join(fixtureDir, "hold-hook.mjs");
      writeFileSync(preload, `
import { existsSync, writeFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { HookService } from ${JSON.stringify(new URL("../../hooks/src/index.ts", import.meta.url).href)};
const submit = HookService.prototype.userPromptSubmit;
HookService.prototype.userPromptSubmit = async function(input, signal) {
  if (input.prompt === "Hold this turn in prompt preparation.") {
    writeFileSync(${JSON.stringify(hookEntered)}, "");
    while (!existsSync(${JSON.stringify(hookRelease)})) await delay(10);
  }
  return submit.call(this, input, signal);
};
`);
      const core = startCore({ workspace, dataDir, token, ...(history ? {} : { nodeArgs: ["--import", pathToFileURL(preload).href] }), env: { MERMAIDE_MODELS_FILE: models, MERMAIDE_DEFAULT_MODEL: "fixture/lesson", MERMAIDE_LOCAL_ONLY: "1" } });
      const { port } = await handshakeOf(core);
      const baseUrl = `http://127.0.0.1:${port}`, client = createClient({ baseUrl, token });
      await approveFixtureTrust(baseUrl, token);
      const session = await client.call("createSession", { body: { title: "Correction ownership" } });
      if (!session.ok) throw new Error(session.error.message);
      const sessionId = session.value.id;
      const submit = async (prompt: string) => {
        const turn = await client.call("createTurn", { params: { id: sessionId }, body: { prompt } });
        if (!turn.ok) throw new Error(turn.error.message);
        return turn.value.id;
      };
      const completed = (id: ReturnType<typeof TurnId.parse>) => expect.poll(() => client.call("getTurn", { params: { id } }), { timeout: 10_000 }).toMatchObject({ ok: true, value: { state: "completed" } });
      await completed(await submit("Compile TypeScript."));
      if (history) {
        const abandoned = await submit("Reply to HISTORICAL_TURN_MARKER.");
        await completed(abandoned);
        // Seed the turn marker written by rewind without changing files or removing the stored reply.
        const db = openDatabase(workspaceDbPath(dataDir, workspaceHash(workspace)));
        try { db.prepare("UPDATE turns SET reverted_by=? WHERE id=?").run("fixture-rewind", abandoned); }
        finally { db.close(); }
        const messages = await client.call("listMessages", { params: { id: sessionId } });
        expect(JSON.stringify(messages)).toContain("RETAINED_REPLY");
        expect(JSON.stringify(messages)).not.toContain("REVERTED_REPLY");
      }
      expect(await client.call("putMemorySettings", { body: { enabled: true, autoLessons: true, byteBudget: 8192, topK: 20 } })).toMatchObject({ ok: true });
      expect(await client.call("putDecisionSettings", { body: { point: "correction_detect", mode: "on", timeoutMs: 10_000, expectedRevision: 0 } })).toMatchObject({ ok: true });
      const source = await submit("No, inspect the compiler error first.");
      await completed(source);
      await Promise.race([adviceStarted, new Promise<never>((_, reject) => AbortSignal.timeout(5000).addEventListener("abort", () => reject(new Error("Correction advice did not dispatch")), { once: true }))]);
      if (history) {
        const advice = requests.find(body => body.includes("Is this user message an explicit correction"));
        expect(advice).toContain("RETAINED_REPLY");
        expect(advice).not.toContain("REVERTED_REPLY");
        await expect.poll(() => client.call("listMemory", {}), { timeout: 10_000 }).toMatchObject({ ok: true, value: { entries: [{ status: "proposed", draft: { lesson: { source: { turnId: source } } } }] } });
      } else {
        const held = await submit("Hold this turn in prompt preparation.");
        await expect.poll(() => existsSync(hookEntered), { timeout: 5000 }).toBe(true);
        const stopped = await client.call("abortTurn", { params: { id: held } });
        expect(stopped).toMatchObject({ ok: true, value: { id: held, state: "preparing" } });
        releaseAdvice();
        await expect.poll(() => client.call("getDecisions", { query: { sessionId, point: "correction_detect" } }), { timeout: 2000 }).toMatchObject({
          ok: true, value: { records: [{ turnId: source, acted: false, reason: "cancelled" }] },
        });
        expect(await client.call("getTurn", { params: { id: held } })).toMatchObject({ ok: true, value: { state: "preparing" } });
        expect(await client.call("listMemory", {})).toMatchObject({ ok: true, value: { entries: [] } });
        expect(requests.some(body => body.includes("MERMAIDE_LESSON_DRAFT"))).toBe(false);
      }
    } finally {
      releaseAdvice();
      writeFileSync(hookRelease, "");
      provider.closeAllConnections();
      await new Promise<void>(resolve => provider.close(() => resolve()));
    }
  }, 30_000);

  it("reports the sandbox as off, with its reason, when it isn't available (task 3.8)", async () => {
    const token = newToken();
    const core = startCore({ workspace: tempDir("ws"), dataDir: tempDir("data"), token, env: { MERMAIDE_SANDBOX: "off" } });
    const handshake = await handshakeOf(core);
    const response = await fetch(`http://127.0.0.1:${handshake.port}/mermaide/v1/sandbox`, { headers: { authorization: `Bearer ${token}` } });
    expect(await response.json()).toEqual({ available: false, mechanism: null, reason: "disabled", detail: "MERMAIDE_SANDBOX=off", layers: [], landlock: null });
    core.child.kill("SIGTERM");
    await core.exited;
  }, 30_000);
  it.skipIf(process.platform !== "linux" || process.env.MERMAIDE_SANDBOX_REQUIRED !== "1")("reports landlock: off, and the sandbox still on, without the Landlock helper (task 3.8)", async ({ skip }) => {
    skip(ROSETTA, ROSETTA_NO_SECCOMP);
    const token = newToken();
    const core = startCore({ workspace: tempDir("ws"), dataDir: tempDir("data"), token, env: { MERMAIDE_LANDLOCK_HELPER: "/nonexistent/landlock-helper" } });
    const handshake = await handshakeOf(core);
    const response = await fetch(`http://127.0.0.1:${handshake.port}/mermaide/v1/sandbox`, { headers: { authorization: `Bearer ${token}` } });
    expect(await response.json()).toEqual({
      available: true,
      mechanism: "bubblewrap",
      reason: null,
      detail: null,
      layers: ["bubblewrap", "seccomp", "egress-proxy"],
      landlock: { state: "off", reason: "helper_missing", detail: "not found: /nonexistent/landlock-helper" },
    });
    core.child.kill("SIGTERM");
    await core.exited;
  }, 30_000);
  it("refuses a second Core for the same workspace, and the first keeps working", async () => {
    const workspace = tempDir("ws");
    const dataDir = tempDir("data");
    const token = newToken();
    const first = startCore({ workspace, dataDir, token });
    const handshake = await handshakeOf(first);
    const second = startCore({ workspace, dataDir, token: newToken() });
    expect(await second.exited).toBe(3);
    expect(second.stdout()).toBe("");
    expect(second.stderr()).toContain(`already running for`);
    expect((await fetch(`http://127.0.0.1:${handshake.port}/v1/health`, { headers: { authorization: `Bearer ${token}` } })).status).toBe(200);
    expect(RunFile.parse(JSON.parse(readFileSync(runFilePath(dataDir, workspaceHash(workspace)), "utf8"))).pid).toBe(first.child.pid);
  }, 30_000);

  it("runs a Core per workspace side by side", async () => {
    const dataDir = tempDir("data");
    const a = startCore({ workspace: tempDir("ws-a"), dataDir, token: newToken() });
    const b = startCore({ workspace: tempDir("ws-b"), dataDir, token: newToken() });
    const [ha, hb] = await Promise.all([handshakeOf(a), handshakeOf(b)]);
    expect(ha.port).not.toBe(hb.port);
  }, 30_000);

  it("exits 2 without a token, or with a short one, and prints nothing on stdout", async () => {
    for (const token of [undefined, "too-short"]) {
      const core = startCore({ workspace: tempDir("ws"), dataDir: tempDir("data"), ...(token === undefined ? {} : { token }) });
      expect(await core.exited).toBe(2);
      expect(core.stdout()).toBe("");
      expect(core.stderr()).toMatch(/MERMAIDE_CORE_TOKEN|at least 43/);
    }
  }, 30_000);
});

describe("workspace lock", () => {
  it("of six Cores started at once on one workspace, exactly one runs; the rest exit 3", async () => {
    const workspace = tempDir("ws");
    const dataDir = tempDir("data");
    const hash = workspaceHash(workspace);
    const cores = Array.from({ length: 6 }, () => startCore({ workspace, dataDir, token: newToken() }));
    // Each Core's own outcome, not "hasn't exited yet after n seconds": on a loaded CI runner a
    // refused Core could take longer than that to get to its lock, and looked like a second owner.
    const outcomes = await Promise.all(cores.map(outcomeOf));
    const owners = cores.filter((_, index) => outcomes[index]?.kind === "handshake");
    const refused = cores.filter((_, index) => {
      const outcome = outcomes[index];
      return outcome?.kind === "exited" && outcome.code === 3;
    });
    expect(owners, JSON.stringify(outcomes)).toHaveLength(1);
    expect(refused, JSON.stringify(outcomes)).toHaveLength(5);
    for (const core of refused) {
      expect(core.stdout()).toBe("");
      expect(core.stderr()).toContain("already running for");
    }
    const owner = owners[0];
    // The owner is still running, holds the lock (this process can't take it), and wrote the run file.
    expect(owner?.child.exitCode).toBeNull();
    const probe = acquireWorkspaceLock(dataDir, hash);
    probe?.release();
    expect(probe).toBeUndefined();
    expect(RunFile.parse(JSON.parse(readFileSync(runFilePath(dataDir, hash), "utf8"))).pid).toBe(owner?.child.pid);
  }, 30_000);

  it("a second Core refuses before it loads the rest of the Core", async () => {
    const workspace = tempDir("ws");
    const dataDir = tempDir("data");
    const first = startCore({ workspace, dataDir, token: newToken() });
    await handshakeOf(first);
    // Record every module the second Core loads. Before the fix, it loaded all of the Core
    // (serve.ts, Fastify, the engine, ...) before it looked at the lock, so on a busy machine it
    // took several seconds to refuse, and the six-Core test above counted it as running.
    const loads = join(tempDir("loads"), "loads.txt");
    const recorder = pathToFileURL(join(here, "fixtures", "record-loads.mjs")).href;
    const second = startCore({ workspace, dataDir, token: newToken(), nodeArgs: ["--import", recorder], env: { MERMAIDE_TEST_LOADS: loads } });
    expect(await second.exited).toBe(3);
    expect(second.stderr()).toContain(`(pid ${first.child.pid}, port `);
    const loaded = readFileSync(loads, "utf8").split("\n").filter((url) => url !== "");
    // The recorder works: it saw the module that took (and was refused) the lock.
    expect(loaded.some((url) => url.endsWith("/cli/src/runfile.ts"))).toBe(true);
    expect(loaded.filter((url) => /\/cli\/src\/serve\.ts$|\/node_modules\/fastify\/|\/packages\/(engine|server|tools|sandbox)\/src\//.test(url))).toEqual([]);
  }, 30_000);

  it("a Core killed with SIGKILL leaves no stale lock: the next one starts at once", async () => {
    const workspace = tempDir("ws");
    const dataDir = tempDir("data");
    const first = startCore({ workspace, dataDir, token: newToken() });
    await handshakeOf(first);
    first.child.kill("SIGKILL");
    await first.exited;
    const second = startCore({ workspace, dataDir, token: newToken() });
    const handshake = await handshakeOf(second);
    expect(handshake.pid).toBe(second.child.pid);
  }, 30_000);

  it("is held until released, and garbage collection doesn't drop it", () => {
    const workspace = tempDir("ws");
    const dataDir = tempDir("data");
    const hash = workspaceHash(workspace);
    // import() takes a URL: a Windows path (`D:\...`) would read as one with the scheme `d:`.
    const runfile = pathToFileURL(join(here, "..", "src", "runfile.ts")).href;
    // Another process takes the lock, forces a GC, and keeps running.
    const holder = spawnSync(
      process.execPath,
      [
        "--expose-gc",
        "--input-type=module",
        "-e",
        `const { acquireWorkspaceLock } = await import(${JSON.stringify(runfile)});
         acquireWorkspaceLock(${JSON.stringify(dataDir)}, ${JSON.stringify(hash)});
         globalThis.gc();
         const { spawnSync } = await import("node:child_process");
         const probe = spawnSync(process.execPath, ["--input-type=module", "-e", ${JSON.stringify(
           `const { acquireWorkspaceLock } = await import(${JSON.stringify(runfile)}); process.stdout.write(acquireWorkspaceLock(${JSON.stringify(dataDir)}, ${JSON.stringify(hash)}) ? "acquired" : "held");`,
         )}]);
         process.stdout.write(String(probe.stdout));`,
      ],
      { encoding: "utf8" },
    );
    expect(holder.stderr).toBe("");
    expect(holder.stdout).toBe("held");
    const lock = acquireWorkspaceLock(dataDir, hash);
    expect(lock).toBeDefined();
    expect(acquireWorkspaceLock(dataDir, hash)).toBeUndefined();
    lock?.release();
    const again = acquireWorkspaceLock(dataDir, hash);
    expect(again).toBeDefined();
    again?.release();
  }, 30_000);

  it.runIf(caseInsensitive())("treats a differently-cased workspace path as the same workspace", async () => {
    const parent = tempDir("case");
    const workspace = join(parent, "CaseWorkspace");
    mkdirSync(workspace);
    const dataDir = tempDir("data");
    expect(workspaceHash(join(parent, "caseworkspace"))).toBe(workspaceHash(workspace));
    const first = startCore({ workspace, dataDir, token: newToken() });
    await handshakeOf(first);
    const second = startCore({ workspace: join(parent, "caseworkspace"), dataDir, token: newToken() });
    expect(await second.exited).toBe(3);
  }, 30_000);
});

describe("file permissions", () => {
  it.runIf(posix)("keeps the data dir, databases, and run files private to the user", async () => {
    const workspace = tempDir("ws");
    const dataDir = join(tempDir("home"), "data");
    const core = startCore({ workspace, dataDir, token: newToken() });
    await handshakeOf(core);
    const hash = workspaceHash(workspace);
    for (const dir of [dataDir, join(dataDir, "run"), join(dataDir, "workspaces"), join(dataDir, "workspaces", hash)]) {
      expect((statSync(dir).mode & 0o777).toString(8), dir).toBe("700");
    }
    for (const file of ["core.db", "core.db-wal", "core.lock"]) {
      const path = join(dataDir, "workspaces", hash, file);
      if (existsSync(path)) expect((statSync(path).mode & 0o777).toString(8), file).toBe("600");
    }
  }, 30_000);

  it.runIf(posix)("tightens an existing run folder with loose permissions", async () => {
    const workspace = tempDir("ws");
    const dataDir = tempDir("data");
    mkdirSync(join(dataDir, "run"), { mode: 0o755 });
    chmodSync(join(dataDir, "run"), 0o755);
    const core = startCore({ workspace, dataDir, token: newToken() });
    await handshakeOf(core);
    expect((statSync(join(dataDir, "run")).mode & 0o777).toString(8)).toBe("700");
  }, 30_000);

  it.runIf(posix)("refuses a run folder that is a symlink, and exits instead of hanging after it started listening", async () => {
    const workspace = tempDir("ws");
    const dataDir = tempDir("data");
    const elsewhere = tempDir("elsewhere");
    symlinkSync(elsewhere, join(dataDir, "run"));
    const core = startCore({ workspace, dataDir, token: newToken() });
    const code = await Promise.race([core.exited, new Promise<"hung">((resolve) => setTimeout(() => resolve("hung"), 10_000))]);
    expect(code).toBe(1);
    expect(core.stdout()).toBe("");
    expect(core.stderr()).toContain("must be a directory, not a link");
    expect(readdirSync(elsewhere)).toEqual([]);
  }, 30_000);
});

describe("run file", () => {
  const content = (pid: number, workspace: string) =>
    RunFile.parse({ port: 1234, version: "0", protocol: 1, pid, workspace, workspaceHash: workspaceHash(workspace), tokenSha256: "0".repeat(64), startedAt: "2026-09-26T12:00:00.000Z" });

  it("is replaced atomically, and removed only by the process that wrote it", () => {
    const workspace = tempDir("ws");
    const path = runFilePath(tempDir("data"), workspaceHash(workspace));
    writeRunFile(path, content(process.pid, workspace));
    writeRunFile(path, content(process.pid, workspace));
    expect(readdirSync(dirname(path))).toEqual([basename(path)]);
    removeRunFile(path, process.ppid);
    expect(existsSync(path)).toBe(true);
    removeRunFile(path, process.pid);
    expect(existsSync(path)).toBe(false);
  });
});

function caseInsensitive(): boolean {
  const probe = mkdtempSync(join(tmpdir(), "mermaide-Case-"));
  try {
    return existsSync(probe.toLowerCase()) && existsSync(probe.toUpperCase().replace(/^\/PRIVATE/, "/private"));
  } finally {
    rmSync(probe, { recursive: true, force: true });
  }
}
