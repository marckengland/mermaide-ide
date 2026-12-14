// dogfood.db and the Core's recorder (task 3.10): runs, crashes and unclean exits, reliability
// events, perf samples, and the IDE's JSONL record.
import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { dogfoodDbPath, DogfoodRecorder, evaluateGate, ideLogPath, parseIdeLog, readDogfoodData, summarizeSessions, type ProcessProbe } from "../src/index.ts";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});
const tempDir = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "mermaide-dogfood-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};
const start = (dataDir: string, options: Partial<Parameters<typeof DogfoodRecorder.start>[0]> = {}) => {
  const started = DogfoodRecorder.start({ dataDir, sessionId: undefined, pid: process.pid, version: "test", workspaceHash: "ws", ...options });
  cleanups.push(() => started.recorder.close());
  return started;
};
const fixture = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "dogfood-run.ts");
/** Run the fixture Core in its own process and return its run id. */
const runChild = (dataDir: string, session: string, how: "kill" | "throw" | "clean") => {
  const child = spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", fixture, dataDir, session, how], { encoding: "utf8", timeout: 30_000 });
  return { runId: child.stdout.trim(), status: child.status, signal: child.signal, stderr: child.stderr };
};

describe("Core runs", () => {
  it("records a run as running, then clean on close, and removes its run lock", () => {
    const dataDir = tempDir();
    const { recorder, crashedRuns } = DogfoodRecorder.start({ dataDir, sessionId: "win-1", pid: 42, version: "1.2.3", workspaceHash: "ws" });
    expect(crashedRuns).toEqual([]);
    expect(readDogfoodData(dataDir, 0).runs).toEqual([{ id: recorder.runId, sessionId: "win-1", startedMs: expect.any(Number), outcome: "running", detail: null }]);
    expect(readdirSync(join(dataDir, "dogfood", "runs")).filter((name) => name.endsWith(".lock"))).toEqual([`${recorder.runId}.lock`]);
    recorder.close();
    expect(readDogfoodData(dataDir, 0).runs[0]).toMatchObject({ outcome: "clean" });
    expect(readdirSync(join(dataDir, "dogfood", "runs"))).toEqual([]);
  });

  it("a run without an IDE session is its own session, and a malformed session id is ignored", () => {
    const dataDir = tempDir();
    const { recorder } = start(dataDir);
    expect(recorder.sessionId).toBe(recorder.runId);
    const other = start(dataDir, { sessionId: "not a valid id; DROP TABLE" }).recorder;
    expect(other.sessionId).toBe(other.runId);
  });

  it("doesn't mark a live Core's run as crashed", () => {
    const dataDir = tempDir();
    const first = start(dataDir).recorder;
    const second = start(dataDir);
    expect(second.crashedRuns).toEqual([]);
    expect(readDogfoodData(dataDir, 0).runs.find((run) => run.id === first.runId)?.outcome).toBe("running");
  });

  it("marks a Core that was killed as crashed when the next Core starts (the bridge's restart)", () => {
    const dataDir = tempDir();
    const killed = runChild(dataDir, "win-7", "kill");
    // Windows has no signals: a killed process reports exit code 1 and no signal.
    if (process.platform === "win32") expect(killed).toMatchObject({ status: 1, signal: null });
    else expect(killed.signal).toBe("SIGKILL");
    expect(readDogfoodData(dataDir, 0).runs).toMatchObject([{ id: killed.runId, outcome: "running" }]);
    // The restarted Core of the same window finds it.
    const { recorder, crashedRuns } = start(dataDir, { sessionId: "win-7" });
    expect(crashedRuns).toEqual([killed.runId]);
    const data = readDogfoodData(dataDir, 0);
    expect(data.runs.find((run) => run.id === killed.runId)).toMatchObject({ outcome: "crashed", detail: `unclean exit: the Core stopped without shutting down (found by ${recorder.runId})` });
    expect(existsSync(join(dataDir, "dogfood", "runs", `${killed.runId}.lock`))).toBe(false);
    expect(data.samples).toMatchObject([{ metric: "startup_ms", value: 123 }]);
    // One window session with two Core runs, crashed.
    expect(summarizeSessions(data)).toMatchObject([{ id: "win-7", outcome: "crashed", coreRuns: 2 }]);
  });

  it("records an uncaught exception as a crash before the process exits", () => {
    const dataDir = tempDir();
    const thrown = runChild(dataDir, "win-8", "throw");
    expect(thrown.status).toBe(1);
    expect(readDogfoodData(dataDir, 0).runs).toMatchObject([{ id: thrown.runId, outcome: "crashed", detail: "uncaught: Error: boom in the Core" }]);
    // Already settled: the next Core's sweep leaves it alone.
    expect(start(dataDir).crashedRuns).toEqual([]);
  });

  it("a clean exit in another process stays clean", () => {
    const dataDir = tempDir();
    const clean = runChild(dataDir, "win-9", "clean");
    expect(clean.status).toBe(0);
    expect(start(dataDir).crashedRuns).toEqual([]);
    expect(readDogfoodData(dataDir, 0).runs.find((run) => run.id === clean.runId)?.outcome).toBe("clean");
  });
});

describe("reliability events", () => {
  it("counts internal turn errors, runtime errors, and store failures, but not provider errors or guard stops", () => {
    const dataDir = tempDir();
    const { recorder } = start(dataDir, { sessionId: "win-2", clean: (text) => text.replaceAll("sk-secret", "[REDACTED]") });
    recorder.recordTurnFailure({ turnId: "trn_1", error: "The provider returned 529 (overloaded)", stopped: false });
    recorder.recordTurnFailure({ turnId: "trn_2", error: "Internal error: guard stop", stopped: true });
    expect(summarizeSessions(readDogfoodData(dataDir, 0))).toMatchObject([{ id: "win-2", outcome: "ok" }]);
    recorder.recordTurnFailure({ turnId: "trn_3", error: `Internal error: Cannot read properties of undefined (key sk-secret) ${"x".repeat(600)}`, stopped: false });
    recorder.recordRuntimeFailure({ kind: "store_failure", turnId: null, detail: "SQLITE_FULL" });
    const data = readDogfoodData(dataDir, 0);
    expect(data.events.map((event) => event.kind)).toEqual(["turn_external_error", "turn_external_error", "turn_internal_error", "store_failure"]);
    const internal = data.events[2]?.detail ?? "";
    expect(internal).toContain("[REDACTED]");
    expect(internal).not.toContain("sk-secret");
    expect(internal).toHaveLength(500);
    expect(summarizeSessions(data)).toMatchObject([{ id: "win-2", outcome: "errored" }]);
  });
});

describe("idle sampling", () => {
  it("records CPU and RSS only for windows with no activity and no running turn", () => {
    vi.useFakeTimers();
    cleanups.push(() => vi.useRealTimers());
    let now = 1_000_000;
    let cpu = 0;
    const probe: ProcessProbe = { nowMs: () => now, cpuMicros: () => cpu, rssBytes: () => 150 * 1024 * 1024 };
    const dataDir = tempDir();
    const { recorder } = start(dataDir, { probe });
    const tick = (cpuMs: number, during?: () => void) => {
      now += 30_000;
      during?.();
      now += 30_000;
      cpu += cpuMs * 1000;
      vi.advanceTimersByTime(60_000);
    };
    recorder.startIdleSampler(60_000);
    tick(30); // idle: 30 ms of CPU in 60 s = 0.05%
    tick(500, () => recorder.noteEvent({ type: "turn.state", data: { turnId: "trn_1", to: "calling_model" } })); // busy
    tick(10); // no event, but the turn is still running
    recorder.noteEvent({ type: "turn.state", data: { turnId: "trn_1", to: "completed" } });
    tick(10); // the event was in this window
    tick(6); // idle again
    const samples = readDogfoodData(dataDir, 0).samples;
    expect(samples.map((s) => [s.metric, Number(s.value.toFixed(3))])).toEqual([
      ["idle_cpu_pct", 0.05],
      ["rss_mb", 150],
      ["idle_cpu_pct", 0.01],
      ["rss_mb", 150],
    ]);
  });
});

describe("reading the record", () => {
  it("reads an empty data dir as empty, and creates nothing", () => {
    const dataDir = tempDir();
    expect(readDogfoodData(dataDir, 0)).toEqual({ runs: [], events: [], samples: [], ide: [], malformedIdeLines: 0 });
    expect(existsSync(dogfoodDbPath(dataDir))).toBe(false);
  });

  it("parses the IDE's JSONL, counting lines that don't parse", () => {
    const text = [
      JSON.stringify({ v: 1, at: 10, session: "win-1", kind: "window_start" }),
      "{not json",
      JSON.stringify({ v: 2, at: 11, session: "win-1", kind: "window_start" }),
      JSON.stringify({ v: 1, at: 12, session: "win-1", kind: "core_exit", detail: "exited with code 1" }),
      JSON.stringify({ v: 1, at: 5, session: "win-0", kind: "window_start" }),
      "",
    ].join("\n");
    expect(parseIdeLog(text, 10)).toEqual({
      records: [
        { atMs: 10, sessionId: "win-1", kind: "window_start", detail: "" },
        { atMs: 12, sessionId: "win-1", kind: "core_exit", detail: "exited with code 1" },
      ],
      malformed: 2,
    });
  });

  it("joins the Core's and the IDE's records into one gate report", () => {
    const dataDir = tempDir();
    const { recorder } = start(dataDir, { sessionId: "win-5" });
    recorder.recordModelStep({ overheadMs: 12 });
    recorder.close();
    mkdirSync(dirname(ideLogPath(dataDir)), { recursive: true });
    const now = Date.now();
    appendFileSync(ideLogPath(dataDir), `${JSON.stringify({ v: 1, at: now, session: "win-5", kind: "window_start" })}\n${JSON.stringify({ v: 1, at: now, session: "win-6", kind: "core_failed", detail: "The Core refused its start options" })}\n`);
    const data = readDogfoodData(dataDir, 0);
    const report = evaluateGate({ sessions: summarizeSessions(data), samples: data.samples, nowMs: now });
    expect(report.gates.find((gate) => gate.id === "crash_free")).toMatchObject({ status: "fail", value: "50.0% of 2 sessions" });
    expect(report.gates.find((gate) => gate.id === "model_overhead")).toMatchObject({ status: "pass", value: "p95 12 ms (1 sample)" });
    expect(report.problemSessions).toMatchObject([{ id: "win-6", outcome: "crashed", reasons: ["the IDE gave up on the Core: The Core refused its start options"] }]);
  });
});
