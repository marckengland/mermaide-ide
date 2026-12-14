// Task 3.10: the IDE's side of the dogfood record, and the whole chain with the bridge: a Core
// killed under the supervisor is restarted, and the window's session is recorded as crashed.
import { EventEmitter } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { CoreState } from "@mermaide/protocol";
import { parseIdeLog, readDogfoodData, summarizeSessions } from "@mermaide/telemetry";
import { afterEach, describe, expect, it } from "vitest";
import { ALREADY_RUNNING_REASON, CoreSupervisor } from "../src/bridge/supervisor.ts";
import { coreDataDir, DogfoodLog, ideLogPath, watchExtensionErrors, type ErrorSource } from "../src/dogfood/log.ts";

const main = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "core", "packages", "cli", "src", "main.ts");
const dirs: string[] = [];
const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const tempDir = (name: string) => {
  const dir = mkdtempSync(join(tmpdir(), `mermaide-ext-${name}-`));
  dirs.push(dir);
  return dir;
};
const until = async (check: () => boolean, what: string, ms = 20_000): Promise<void> => {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
};
const records = (dataDir: string) => parseIdeLog(readFileSync(ideLogPath(dataDir), "utf8")).records;

describe("DogfoodLog", () => {
  it("writes JSON lines the Core's reader parses, under the Core's data dir", () => {
    const dataDir = tempDir("data");
    let now = 1000;
    const log = new DogfoodLog({ path: ideLogPath(dataDir), now: () => now++, sessionId: "win_a" });
    log.record("window_start", "1.105.0");
    log.error("command", new TypeError("x is undefined"));
    log.record("extension_error", "y".repeat(600));
    log.record("window_end");
    const parsed = parseIdeLog(readFileSync(ideLogPath(dataDir), "utf8"));
    expect(parsed.malformed).toBe(0);
    expect(parsed.records.map((record) => [record.atMs, record.sessionId, record.kind])).toEqual([
      [1000, "win_a", "window_start"],
      [1001, "win_a", "extension_error"],
      [1002, "win_a", "extension_error"],
      [1003, "win_a", "window_end"],
    ]);
    expect(parsed.records[1]?.detail).toBe("command: TypeError: x is undefined");
    expect(parsed.records[2]?.detail).toHaveLength(500);
    expect(summarizeSessions({ runs: [], events: [], ide: parsed.records })).toMatchObject([{ id: "win_a", outcome: "errored" }]);
    expect(coreDataDir({}, "/home/me")).toBe(join("/home/me", ".mermaide", "data"));
    expect(coreDataDir({ MERMAIDE_CORE_DATA_DIR: "/data" }, "/home/me")).toBe("/data");
  });

  it("records nothing when turned off, and a write failure doesn't throw", () => {
    const dataDir = tempDir("data");
    const off = new DogfoodLog({ path: undefined });
    off.record("window_start");
    expect(off.enabled).toBe(false);
    expect(existsSync(join(dataDir, "dogfood"))).toBe(false);
    const errors: string[] = [];
    // A regular file used as a folder: no OS can create the log under it.
    const notAFolder = join(dataDir, "not-a-folder");
    writeFileSync(notAFolder, "");
    const broken = new DogfoodLog({ path: join(notAFolder, "nope", "ide.jsonl"), onError: (line) => errors.push(line) });
    broken.record("window_start");
    broken.record("window_end");
    expect(errors).toHaveLength(1);
  });

  it("turns the bridge's states into Core exits and failures, but not another window's Core", () => {
    const dataDir = tempDir("data");
    const log = new DogfoodLog({ path: ideLogPath(dataDir), sessionId: "win_b" });
    const states: CoreState[] = [
      { kind: "starting" },
      { kind: "healthy", version: "1", protocol: 1, pid: 1 },
      { kind: "restarting", attempt: 1, inMs: 1000, reason: "killed by SIGSEGV" },
      { kind: "failed", reason: ALREADY_RUNNING_REASON },
      { kind: "failed", reason: "The Core refused its start options (see the logs)" },
      { kind: "stopped" },
    ];
    for (const state of states) log.observeCoreState(state);
    expect(records(dataDir).map((record) => [record.kind, record.detail])).toEqual([
      ["core_exit", "killed by SIGSEGV (restart attempt 1)"],
      ["core_failed", "The Core refused its start options (see the logs)"],
    ]);
  });

  it("records uncaught errors from this extension's code only, and stops when disposed", () => {
    const dataDir = tempDir("data");
    const log = new DogfoodLog({ path: ideLogPath(dataDir), sessionId: "win_c" });
    const emitter = new EventEmitter();
    const source: ErrorSource = { on: (event, listener) => emitter.on(event, listener), off: (event, listener) => emitter.off(event, listener) };
    const stop = watchExtensionErrors({ log, extensionPath: "/app/extensions/mermaide", source });
    const ours = new Error("ours");
    ours.stack = "Error: ours\n    at /app/extensions/mermaide/dist/extension.js:10:5";
    const theirs = new Error("theirs");
    theirs.stack = "Error: theirs\n    at /home/me/.vscode/extensions/other/main.js:1:1";
    emitter.emit("unhandledRejection", ours);
    emitter.emit("uncaughtExceptionMonitor", theirs);
    emitter.emit("unhandledRejection", "a string, no stack");
    stop();
    emitter.emit("unhandledRejection", ours);
    expect(records(dataDir).map((record) => record.detail)).toEqual(["uncaught: Error: ours"]);
    expect(emitter.listenerCount("unhandledRejection")).toBe(0);
  });

  it("with the bridge: a killed Core is restarted, and the window's session is crashed in both records", async () => {
    const dataDir = tempDir("data");
    const log = new DogfoodLog({ path: ideLogPath(dataDir), sessionId: "win_live" });
    log.record("window_start");
    const supervisor = new CoreSupervisor({
      launch: { node: process.execPath, entry: [main], workspace: tempDir("ws"), dataDir, env: { MERMAIDE_DOGFOOD_SESSION: log.sessionId } },
      onState: (state) => log.observeCoreState(state),
      onReady: () => undefined,
      onLog: () => undefined,
      restartDelay: () => 50,
    });
    cleanups.push(() => supervisor.stop());
    supervisor.start();
    await until(() => supervisor.state.kind === "healthy", "healthy");
    const firstPid = supervisor.pid;
    process.kill(firstPid ?? 0, "SIGKILL");
    await until(() => supervisor.state.kind === "healthy" && supervisor.pid !== firstPid, "healthy again");
    await supervisor.stop();
    log.record("window_end");
    const data = readDogfoodData(dataDir, 0);
    expect(data.runs.map((run) => [run.sessionId, run.outcome])).toEqual([
      ["win_live", "crashed"],
      ["win_live", "clean"],
    ]);
    expect(data.ide.map((record) => record.kind)).toEqual(["window_start", "core_exit", "window_end"]);
    expect(summarizeSessions(data)).toMatchObject([{ id: "win_live", outcome: "crashed", coreRuns: 2 }]);
  }, 60_000);
});
