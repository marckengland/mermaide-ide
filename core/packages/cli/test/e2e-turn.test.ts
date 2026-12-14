// M1 end to end: a Core started like the IDE starts it runs a turn against a model from the
// user's models.yaml, through Egress, reports normalized usage, and records it in telemetry.db.
import { spawn } from "node:child_process";
import { approveFixtureTrust } from "./fixture-trust.ts";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Handshake } from "@mermaide/protocol";
import { readDogfoodData } from "@mermaide/telemetry";
import { afterEach, describe, expect, it } from "vitest";
import { removeDir, stopChild } from "./support.ts";

const main = join(dirname(fileURLToPath(import.meta.url)), "..", "src", "main.ts");
const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const chunk = (delta: unknown, finish: string | null = null) => ({ id: "c", object: "chat.completion.chunk", created: 1, model: "m", choices: [{ index: 0, delta, finish_reason: finish }] });

interface TurnRun {
  readonly state: string;
  readonly stderr: string;
  readonly seen: readonly string[];
  /** The model requests' bodies. */
  readonly bodies: readonly string[];
  readonly stream: string;
  readonly dir: string;
  readonly sessionId: string;
  readonly turnId: string;
  readonly get: (path: string) => Promise<Response>;
  readonly post: (path: string, body: unknown) => Promise<Response>;
}

/**
 * Start a fake Chat Completions server and a Core process on a fresh data dir, run one turn,
 * and collect the SSE stream. `prepare` can change the data dir before the Core starts.
 */
async function runTurn(prepare: (dataDir: string) => void = () => undefined, extraEnv: NodeJS.ProcessEnv = {}): Promise<TurnRun> {
  const seen: string[] = [];
  const bodies: string[] = [];
  const server: Server = createServer((req, res) => {
    seen.push(`${req.method} ${req.url} ${req.headers.authorization ?? ""}`);
    let body = "";
    req.on("data", (data: Buffer) => (body += data.toString()));
    req.on("end", () => {
      bodies.push(body);
      res.writeHead(200, { "content-type": "text/event-stream" });
      for (const event of [chunk({ role: "assistant", content: "Hello from the fake model." }), chunk({}, "stop"), { id: "c", object: "chat.completion.chunk", created: 1, model: "m", choices: [], usage: { prompt_tokens: 1200, completion_tokens: 8, total_tokens: 1208, prompt_tokens_details: { cached_tokens: 1000 } } }]) {
        res.write(`data: ${JSON.stringify(event)}\n\n`);
      }
      res.end("data: [DONE]\n\n");
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;

  const dir = mkdtempSync(join(tmpdir(), "mermaide-e2e-"));
  cleanups.push(() => removeDir(dir));
  const models = join(dir, "models.yaml");
  writeFileSync(
    models,
    `version: 1
providers:
  fake: { name: Fake, sdk: openai-compatible, api: "http://127.0.0.1:${port}/v1", env: [FAKE_API_KEY] }
models:
  fake/model-1: { price: { input: 2, output: 8, cacheRead: 0.2 } }
roles:
  default: [fake/model-1]
`,
  );
  const dataDir = join(dir, "data");
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  prepare(dataDir);
  const token = randomBytes(32).toString("base64url");
  // A home and config folder of their own (outside the workspace), so the user's real ~/.kiro,
  // ~/.claude, and ~/.mermaide stay out of the Core.
  const home = mkdtempSync(join(tmpdir(), "mermaide-e2e-home-"));
  cleanups.push(() => removeDir(home));
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, USERPROFILE: home, MERMAIDE_CONFIG_DIR: join(home, ".mermaide"), MERMAIDE_CORE_TOKEN: token, MERMAIDE_MODELS_FILE: models, FAKE_API_KEY: "sk-fake", MERMAIDE_TEST: "1", MERMAIDE_KEYCHAIN: "memory", ...extraEnv };
  delete env.MERMAIDE_DEFAULT_MODEL;
  const child = spawn(process.execPath, [main, "serve", "--handshake", "--workspace", dir, "--data-dir", dataDir], { env, stdio: ["pipe", "pipe", "pipe"] });
  // Runs before the folders are removed (cleanups run in reverse), and waits for the exit.
  cleanups.push(() => stopChild(child));
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (c: Buffer) => (stdout += c.toString()));
  child.stderr.on("data", (c: Buffer) => (stderr += c.toString()));
  for (let i = 0; i < 500 && !stdout.includes("\n"); i++) await new Promise((r) => setTimeout(r, 20));
  const handshake = Handshake.parse(JSON.parse(stdout.split("\n")[0] ?? "null"));
  const base = `http://127.0.0.1:${handshake.port}`;
  const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };
    await approveFixtureTrust(base, token);

  // Subscribe to events before starting the turn.
  const events: string[] = [];
  const controller = new AbortController();
  void (async () => {
    const response = await fetch(`${base}/v1/event`, { headers: { authorization: `Bearer ${token}` }, signal: controller.signal });
    const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
    for (;;) {
      const { value, done } = await reader.read().catch(() => ({ value: undefined, done: true }));
      if (done) return;
      events.push(value ?? "");
    }
  })();
  cleanups.push(() => controller.abort());
  await new Promise((r) => setTimeout(r, 200));

  const session = (await (await fetch(`${base}/v1/sessions`, { method: "POST", headers, body: "{}" })).json()) as { id: string };
  const turn = (await (await fetch(`${base}/v1/sessions/${session.id}/turns`, { method: "POST", headers, body: JSON.stringify({ prompt: "Say hello" }) })).json()) as { id: string };
  let state = "";
  for (let i = 0; i < 200 && state !== "completed" && state !== "failed"; i++) {
    await new Promise((r) => setTimeout(r, 50));
    state = ((await (await fetch(`${base}/v1/turns/${turn.id}`, { headers })).json()) as { state: string }).state;
  }
  await new Promise((r) => setTimeout(r, 100));
  return { state, stderr, seen, bodies, stream: events.join(""), dir, sessionId: session.id, turnId: turn.id, get: (path) => fetch(`${base}${path}`, { headers }), post: (path, body) => fetch(`${base}${path}`, { method: "POST", headers, body: JSON.stringify(body) }) };
}

const eventData = (stream: string, type: string): unknown => {
  const line = new RegExp(`event: ${type.replace(".", "\\.")}\\ndata: (.+)\\n`).exec(stream)?.[1];
  return line === undefined ? undefined : (JSON.parse(line) as { data: unknown }).data;
};

describe("a turn through the Core process", () => {
  it("uses roles.default from models.yaml, a key from the environment, and records priced usage in telemetry.db", async () => {
    const run = await runTurn();
    expect(run.state, run.stderr).toBe("completed");
    expect(run.seen).toEqual(["POST /v1/chat/completions Bearer sk-fake"]);
    const data = eventData(run.stream, "model.usage") as { record: Record<string, unknown>; priceSnapshotId: string; callId: string; cost: { usd: number; complete: boolean } } | undefined;
    expect(data).toBeDefined();
    expect(data?.record).toMatchObject({ model: "fake/model-1", input: 200, cacheRead: 1000, output: 8, incomplete: false, sessionId: run.sessionId, turnId: run.turnId });
    expect(data?.priceSnapshotId).toMatch(/^ps_[0-9a-f]{32}$/);
    // 200 uncached × $2 + 1000 cached × $0.20 + 8 output × $8, per million tokens.
    expect(data?.callId).toMatch(/^llm_/);
    expect(data?.cost).toMatchObject({ basis: "catalog", complete: true });
    expect(data?.cost.usd).toBeCloseTo(664 / 1e6, 15);
    // The call is in telemetry.db and in the rollups.
    const rollup = (await (await run.get("/mermaide/v1/usage?group=session&scope=workspace")).json()) as { rows: { key: string; calls: number; tokens: Record<string, number>; costUsd: Record<string, number> }[] };
    expect(rollup.rows).toMatchObject([{ key: run.sessionId, calls: 1, tokens: { input: 200, cacheRead: 1000, output: 8 } }]);
    expect(rollup.rows[0]?.costUsd.cacheRead).toBeCloseTo(200 / 1e6, 15);
    const audit = readFileSync(join(run.dir, "data", "audit", "egress.jsonl"), "utf8");
    expect(audit).toContain('"purpose":"model:fake"');
    expect(audit).not.toContain("sk-fake");
  }, 60_000);

  it("records the run, its startup time, and the turn's model-call overhead in dogfood.db (task 3.10)", async () => {
    const run = await runTurn(undefined, { MERMAIDE_DOGFOOD_SESSION: "win-e2e" });
    expect(run.state, run.stderr).toBe("completed");
    const data = readDogfoodData(join(run.dir, "data"), 0);
    expect(data.runs).toMatchObject([{ sessionId: "win-e2e", outcome: "running" }]);
    const metrics = data.samples.map((sample) => sample.metric);
    expect(metrics).toContain("startup_ms");
    expect(metrics.filter((metric) => metric === "model_overhead_ms")).toHaveLength(1);
    const overhead = data.samples.find((sample) => sample.metric === "model_overhead_ms")?.value ?? -1;
    expect(overhead).toBeGreaterThanOrEqual(0);
    expect(overhead).toBeLessThan(1000);
    expect(data.events).toEqual([]);
  }, 60_000);

  it("starts Core but refuses model calls when telemetry.db is corrupt", async () => {
    const run = await runTurn((dataDir) => writeFileSync(join(dataDir, "telemetry.db"), "not a database ".repeat(20)));
    expect(run.state, run.stderr).toBe("failed");
    expect(run.stderr).toContain("telemetry.db can't be opened");
    expect(run.seen).toEqual([]);
    expect(eventData(run.stream, "model.usage")).toBeUndefined();
    const turn = await (await run.get(`/v1/turns/${run.turnId}`)).json();
    expect(JSON.stringify(turn)).toContain("Budget storage is unavailable");
    const usage = await run.get("/mermaide/v1/usage?group=day");
    expect(usage.status).toBe(503);
  }, 60_000);

  it("keeps excluded files out of steering's #[[file:]] and out of attachments (R38)", async () => {
    const run = await runTurn((dataDir) => {
      const ws = dirname(dataDir);
      mkdirSync(join(ws, ".mermaide", "steering"), { recursive: true });
      writeFileSync(join(ws, ".mermaide", "steering", "rule.md"), "---\ninclusion: always\n---\nRead these. #[[file:private.md]] #[[file:public.md]] #[[file:vendor.md]]\n");
      writeFileSync(join(ws, ".mermaideignore"), "private.md\n");
      writeFileSync(join(ws, ".cursorignore"), "vendor.md\n");
      writeFileSync(join(ws, "private.md"), "excluded-private-content\n");
      writeFileSync(join(ws, "vendor.md"), "excluded-vendor-content\n");
      writeFileSync(join(ws, "public.md"), "public-steering-content\n");
    });
    expect(run.state, run.stderr).toBe("completed");
    const sent = run.bodies.join("\n");
    expect(sent).toContain("public-steering-content");
    expect(sent).not.toContain("excluded-private-content");
    expect(sent).not.toContain("excluded-vendor-content");
    expect(sent).toContain("#[[file:private.md]] was not inlined: excluded by .mermaideignore");
    expect(sent).toContain("#[[file:vendor.md]] was not inlined: excluded by .cursorignore");
    // A #File reference to an excluded file fails the send; a .gitignore'd one doesn't.
    const reference = (source: string) => ({ prompt: "Look", references: [{ type: "reference", kind: "file", label: `#File ${source}`, source, text: "x" }] });
    const refused = await run.post(`/v1/sessions/${run.sessionId}/turns`, reference("private.md"));
    expect(refused.status).toBe(400);
    expect(JSON.stringify(await refused.json())).toContain("#File private.md can't be attached: it's excluded by .mermaideignore");
    writeFileSync(join(run.dir, ".gitignore"), "public.md\n");
    expect((await run.post(`/v1/sessions/${run.sessionId}/turns`, reference("public.md"))).ok).toBe(true);
    // The IDE's check for #File and #Folder (token required, like every route).
    const checked = await run.post("/mermaide/v1/exclusion/check", { paths: ["private.md", join(run.dir, "vendor.md"), "public.md", "rule.md"] });
    expect(await checked.json()).toEqual({
      results: [
        { path: "private.md", excluded: "excluded by .mermaideignore", ignored: true },
        { path: join(run.dir, "vendor.md"), excluded: "excluded by .cursorignore", ignored: true },
        { path: "public.md", excluded: null, ignored: true },
        { path: "rule.md", excluded: null, ignored: false },
      ],
    });
    const port = new URL(checked.url).port;
    expect((await fetch(`http://127.0.0.1:${port}/mermaide/v1/exclusion/check`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ paths: ["private.md"] }) })).status).toBe(401);
    // A Core from source and a turn, as in the tests above: about 0.8 s on macOS, over 5 s on the Windows runner.
  }, 60_000);
});
