// Task 3.10: a real Core process records its runs in dogfood.db. A clean stop is clean; a Core
// that's killed is found by the next one (the IDE bridge's restart) and counted as a crash.
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULT_GATE_BUDGETS, dogfoodDbPath, readDogfoodData, summarizeSessions } from "@mermaide/telemetry";
import { afterEach, describe, expect, it } from "vitest";
import { runFilePath, workspaceHash } from "../src/runfile.ts";
import { removeDir, stopChild } from "./support.ts";

const main = join(dirname(fileURLToPath(import.meta.url)), "..", "src", "main.ts");
const dirs: string[] = [];
const children: ReturnType<typeof spawn>[] = [];
afterEach(async () => {
  await Promise.all(children.splice(0).map(stopChild));
  for (const dir of dirs.splice(0)) removeDir(dir);
});
const tempDir = (name: string) => {
  const dir = mkdtempSync(join(tmpdir(), `mermaide-${name}-`));
  dirs.push(dir);
  return dir;
};

/** Start a Core like the IDE does and wait for its handshake. */
async function startCore(input: { readonly workspace: string; readonly dataDir: string; readonly env?: NodeJS.ProcessEnv }) {
  // A home and config folder of their own, so the user's real ~/.kiro, ~/.claude, and ~/.mermaide stay out of the Core.
  const home = tempDir("home");
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, USERPROFILE: home, MERMAIDE_CONFIG_DIR: join(home, ".mermaide"), MERMAIDE_CORE_TOKEN: randomBytes(32).toString("base64url"), MERMAIDE_TEST: "1", MERMAIDE_KEYCHAIN: "memory", ...input.env };
  delete env.MERMAIDE_DEFAULT_MODEL;
  const child = spawn(process.execPath, [main, "serve", "--handshake", "--port", "0", "--workspace", input.workspace, "--data-dir", input.dataDir], { env, stdio: ["pipe", "pipe", "pipe"] });
  children.push(child);
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString()));
  child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
  const exited = new Promise<number | null>((resolve) => child.on("exit", (code) => resolve(code)));
  for (let i = 0; i < 500 && !stdout.includes("\n"); i++) {
    if (child.exitCode !== null) throw new Error(`Core exited: ${stderr}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  if (!stdout.includes("\n")) throw new Error(`no handshake: ${stderr}`);
  // The IDE's stop: close the Core's stdin (works on every OS, unlike SIGTERM on Windows).
  const stop = () => {
    child.stdin.end();
    return exited;
  };
  return { child, exited, stop, stderr: () => stderr };
}

describe("dogfood.db from a real Core", () => {
  it("closing stdin stops the Core cleanly on every OS: exit 0, a clean run, no run file, no run lock", async () => {
    const workspace = tempDir("ws");
    const dataDir = tempDir("data");
    const core = await startCore({ workspace, dataDir, env: { MERMAIDE_DOGFOOD_SESSION: "win-stdin" } });
    const runFile = runFilePath(dataDir, workspaceHash(workspace));
    expect(existsSync(runFile)).toBe(true);
    expect(await core.stop()).toBe(0);
    expect(core.stderr()).toContain('"signal":"stdin closed"');
    expect(readDogfoodData(dataDir, 0).runs).toMatchObject([{ sessionId: "win-stdin", outcome: "clean" }]);
    expect(existsSync(runFile)).toBe(false);
    expect(readdirSync(join(dataDir, "dogfood", "runs")).filter((name) => name.includes(".lock"))).toEqual([]);
  }, 60_000);

  // Windows can't deliver SIGTERM to a handler: kill("SIGTERM") is TerminateProcess there.
  it.skipIf(process.platform === "win32")("a SIGTERM stop is a clean run with its startup time", async () => {
    const workspace = tempDir("ws");
    const dataDir = tempDir("data");
    const core = await startCore({ workspace, dataDir, env: { MERMAIDE_DOGFOOD_SESSION: "win-clean" } });
    core.child.kill("SIGTERM");
    await core.exited;
    const data = readDogfoodData(dataDir, 0);
    expect(data.runs).toMatchObject([{ sessionId: "win-clean", outcome: "clean" }]);
    const startup = data.samples.filter((sample) => sample.metric === "startup_ms");
    expect(startup).toHaveLength(1);
    // Process start to handshake, so more than 0 and (on any sane machine) well under the handshake timeout.
    expect(startup[0]?.value).toBeGreaterThan(0);
    expect(startup[0]?.value).toBeLessThan(15_000);
    expect(summarizeSessions(data)).toMatchObject([{ id: "win-clean", outcome: "ok", coreRuns: 1 }]);
  }, 60_000);

  it("a killed Core is recorded as crashed by the restarted one, and the window's session isn't crash-free", async () => {
    const workspace = tempDir("ws");
    const dataDir = tempDir("data");
    const first = await startCore({ workspace, dataDir, env: { MERMAIDE_DOGFOOD_SESSION: "win-restart" } });
    first.child.kill("SIGKILL");
    await first.exited;
    const second = await startCore({ workspace, dataDir, env: { MERMAIDE_DOGFOOD_SESSION: "win-restart" } });
    expect(second.stderr()).toContain("earlier Cores stopped without shutting down");
    const data = readDogfoodData(dataDir, 0);
    expect(data.runs.map((run) => run.outcome)).toEqual(["crashed", "running"]);
    expect(data.runs[0]?.detail).toMatch(/^unclean exit: the Core stopped without shutting down \(found by run_/);
    expect(summarizeSessions(data)).toMatchObject([{ id: "win-restart", outcome: "crashed", coreRuns: 2 }]);
    await second.stop();
    expect(readDogfoodData(dataDir, 0).runs.map((run) => run.outcome)).toEqual(["crashed", "clean"]);
  }, 60_000);

  it("`mermaide dogfood` prints the local report without creating or changing anything", async () => {
    const workspace = tempDir("ws");
    const dataDir = tempDir("data");
    const core = await startCore({ workspace, dataDir, env: { MERMAIDE_DOGFOOD_SESSION: "win-report" } });
    await core.stop();
    const text = spawnSync(process.execPath, [main, "dogfood", "--data-dir", dataDir], { encoding: "utf8" });
    expect(text.status).toBe(0);
    expect(text.stdout).toContain(`Record: ${dataDir}`);
    expect(text.stdout).toMatch(/PASS {5}Crash-free sessions +100\.0% of 1 session /);
    // The report judges the startup it recorded against R41.3's 2 s (strictly below). This Core
    // runs from source, not the bundle, so the verdict isn't the test's: bundled-core.test.ts times the budget.
    const [startup] = readDogfoodData(dataDir, 0).samples.filter((sample) => sample.metric === "startup_ms");
    expect(startup).toBeDefined();
    const verdict = (startup?.value ?? Infinity) < DEFAULT_GATE_BUDGETS.startupMsP95 ? "PASS" : "FAIL";
    expect(text.stdout).toMatch(new RegExp(`${verdict} {5}Core startup \\(handshake\\) +p95 \\d+ ms \\(1 sample\\)`));
    expect(text.stdout).toMatch(/NOT RUN +Security scenarios so far/);
    // The day is held only if its startup passed (from source on Windows it's ~2.5 s).
    expect(text.stdout).toMatch(new RegExp(`PENDING +Consecutive days held +${verdict === "PASS" ? 1 : 0} of 14 days`));
    const json = JSON.parse(spawnSync(process.execPath, [main, "dogfood", "--json", "--data-dir", dataDir], { encoding: "utf8" }).stdout) as { verdict: string; passed: boolean };
    expect(json).toMatchObject({ verdict: "failed", passed: false });
    const empty = tempDir("empty");
    expect(spawnSync(process.execPath, [main, "dogfood", "--data-dir", empty], { encoding: "utf8" }).stdout).toMatch(/PENDING +Crash-free sessions +no sessions yet/);
    expect(existsSync(dogfoodDbPath(empty))).toBe(false);
  }, 60_000);

  it("MERMAIDE_DOGFOOD=0 records nothing", async () => {
    const workspace = tempDir("ws");
    const dataDir = tempDir("data");
    const core = await startCore({ workspace, dataDir, env: { MERMAIDE_DOGFOOD: "0" } });
    await core.stop();
    expect(existsSync(dogfoodDbPath(dataDir))).toBe(false);
  }, 60_000);
});
