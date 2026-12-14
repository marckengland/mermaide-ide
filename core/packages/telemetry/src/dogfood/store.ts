import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { timeSortableId } from "@mermaide/engine";
import { acquireExclusiveLock, migrate, openDatabase, type Db, type Migration } from "@mermaide/storage";
import { z } from "zod";
import type { IdeEventKind, IdeRecord, PerfMetric, PerfSample, ReliabilityKind, ReliabilityRecord, RunOutcome, RunRecord } from "./report.ts";

/**
 * dogfood.db (task 3.10): the Core's local reliability and performance record, one database per
 * user in `<data>/dogfood.db`, shared by every Core like telemetry.db. Nothing in it leaves the
 * machine. It holds ids, timestamps, outcomes, and error messages (redacted, and cut to 500
 * characters); no prompts or code. Plain SQL migrations; never edit a released one.
 */
export const dogfoodMigrations: readonly Migration[] = [
  {
    version: 1,
    name: "dogfood",
    sql: `
      -- One row per Core process. session_id is the IDE window's dogfood session
      -- (MERMAIDE_DOGFOOD_SESSION), so restarts inside one window share it; a Core started
      -- without the IDE is its own session. A row still 'running' whose run lock is free
      -- belongs to a Core that died without shutting down: the next Core marks it 'crashed'.
      CREATE TABLE core_run (
        id             TEXT PRIMARY KEY,
        session_id     TEXT NOT NULL,
        pid            INTEGER NOT NULL,
        version        TEXT NOT NULL,
        workspace_hash TEXT NOT NULL,
        started_ms     INTEGER NOT NULL,
        ended_ms       INTEGER,
        outcome        TEXT NOT NULL CHECK (outcome IN ('running', 'clean', 'crashed')),
        detail         TEXT
      ) STRICT;
      CREATE INDEX core_run_session ON core_run (session_id);
      CREATE INDEX core_run_started ON core_run (started_ms);
      CREATE INDEX core_run_open ON core_run (outcome) WHERE outcome = 'running';
      -- Failures inside a run. turn_external_error (provider, user, or guard stops) is kept for
      -- context and doesn't count against the session; the other kinds do.
      CREATE TABLE reliability_event (
        id         TEXT PRIMARY KEY,
        ts_ms      INTEGER NOT NULL,
        run_id     TEXT NOT NULL REFERENCES core_run (id),
        session_id TEXT NOT NULL,
        kind       TEXT NOT NULL CHECK (kind IN ('turn_internal_error', 'runtime_error', 'store_failure', 'turn_external_error')),
        turn_id    TEXT,
        detail     TEXT NOT NULL
      ) STRICT;
      CREATE INDEX reliability_event_ts ON reliability_event (ts_ms);
      -- Performance samples from real use (R41.3, R41.4, R41.6).
      CREATE TABLE perf_sample (
        id     INTEGER PRIMARY KEY,
        ts_ms  INTEGER NOT NULL,
        run_id TEXT NOT NULL REFERENCES core_run (id),
        metric TEXT NOT NULL CHECK (metric IN ('startup_ms', 'model_overhead_ms', 'idle_cpu_pct', 'rss_mb')),
        value  REAL NOT NULL CHECK (value >= 0)
      ) STRICT;
      CREATE INDEX perf_sample_metric ON perf_sample (metric, ts_ms);
    `,
  },
];

/** Where the IDE's extension host appends its side of the record (see extensions/mermaide/src/dogfood). */
export const ideLogPath = (dataDir: string): string => join(dataDir, "dogfood", "ide.jsonl");
export const dogfoodDbPath = (dataDir: string): string => join(dataDir, "dogfood.db");
const runLockPath = (dataDir: string, runId: string): string => join(dataDir, "dogfood", "runs", `${runId}.lock`);
/** A released run lock's file, and the rollback journal SQLite keeps next to it while it's held. */
const removeLockFiles = (path: string): void => {
  rmSync(path, { force: true });
  rmSync(`${path}-journal`, { force: true });
};

/** Records are kept this long; older ones are pruned when a Core starts. */
export const DOGFOOD_RETENTION_MS = 90 * 24 * 60 * 60_000;
const DETAIL_CHARS = 500;

const RunRow = z.object({ id: z.string(), session_id: z.string(), started_ms: z.number().int(), outcome: z.enum(["running", "clean", "crashed"]), detail: z.string().nullable() });
const EventRow = z.object({ ts_ms: z.number().int(), session_id: z.string(), kind: z.enum(["turn_internal_error", "runtime_error", "store_failure", "turn_external_error"]), detail: z.string() });
const SampleRow = z.object({ ts_ms: z.number().int(), metric: z.enum(["startup_ms", "model_overhead_ms", "idle_cpu_pct", "rss_mb"]), value: z.number() });

export class DogfoodStore {
  readonly #db: Db;

  private constructor(db: Db) {
    this.#db = db;
  }

  static open(path: string): DogfoodStore {
    const db = openDatabase(path);
    // NORMAL, not the workspace database's FULL: in WAL mode a commit still survives the process
    // crashing (the case this database is about); only an OS crash or power loss can drop the
    // last few records. It saves the idle sampler an fsync a minute (R41.6).
    db.pragma("synchronous = NORMAL");
    try {
      migrate(db, dogfoodMigrations);
    } catch (error) {
      db.close();
      throw error;
    }
    return new DogfoodStore(db);
  }

  startRun(run: { readonly id: string; readonly sessionId: string; readonly pid: number; readonly version: string; readonly workspaceHash: string; readonly startedMs: number }): void {
    this.#db
      .prepare("INSERT INTO core_run (id, session_id, pid, version, workspace_hash, started_ms, outcome) VALUES (?, ?, ?, ?, ?, ?, 'running')")
      .run(run.id, run.sessionId, run.pid, run.version, run.workspaceHash, run.startedMs);
  }

  /** Settle a run that's still running. Returns false when it was already settled. */
  finishRun(id: string, outcome: Exclude<RunOutcome, "running">, endedMs: number, detail: string | null): boolean {
    return this.#db.prepare("UPDATE core_run SET outcome = ?, ended_ms = ?, detail = ? WHERE id = ? AND outcome = 'running'").run(outcome, endedMs, detail, id).changes > 0;
  }

  openRuns(): string[] {
    return this.#db
      .prepare("SELECT id FROM core_run WHERE outcome = 'running'")
      .all()
      .map((row) => z.object({ id: z.string() }).parse(row).id);
  }

  recordEvent(event: { readonly id: string; readonly tsMs: number; readonly runId: string; readonly sessionId: string; readonly kind: ReliabilityKind; readonly turnId: string | null; readonly detail: string }): void {
    this.#db.prepare("INSERT INTO reliability_event (id, ts_ms, run_id, session_id, kind, turn_id, detail) VALUES (?, ?, ?, ?, ?, ?, ?)").run(event.id, event.tsMs, event.runId, event.sessionId, event.kind, event.turnId, event.detail);
  }

  recordSample(sample: { readonly runId: string; readonly tsMs: number; readonly metric: PerfMetric; readonly value: number }): void {
    this.recordSamples([sample]);
  }

  /** Several samples in one transaction (one commit). */
  recordSamples(samples: readonly { readonly runId: string; readonly tsMs: number; readonly metric: PerfMetric; readonly value: number }[]): void {
    const insert = this.#db.prepare("INSERT INTO perf_sample (ts_ms, run_id, metric, value) VALUES (?, ?, ?, ?)");
    this.#db.transaction(() => {
      for (const sample of samples) insert.run(sample.tsMs, sample.runId, sample.metric, sample.value);
    })();
  }

  /** Everything from `sinceMs` on: runs by start time, events and samples by their own time. */
  read(sinceMs: number): { readonly runs: RunRecord[]; readonly events: ReliabilityRecord[]; readonly samples: PerfSample[] } {
    const runs = this.#db
      .prepare("SELECT id, session_id, started_ms, outcome, detail FROM core_run WHERE started_ms >= ? ORDER BY started_ms")
      .all(sinceMs)
      .map((row) => RunRow.parse(row))
      .map((row) => ({ id: row.id, sessionId: row.session_id, startedMs: row.started_ms, outcome: row.outcome, detail: row.detail }));
    const events = this.#db
      .prepare("SELECT ts_ms, session_id, kind, detail FROM reliability_event WHERE ts_ms >= ? ORDER BY ts_ms")
      .all(sinceMs)
      .map((row) => EventRow.parse(row))
      .map((row) => ({ tsMs: row.ts_ms, sessionId: row.session_id, kind: row.kind, detail: row.detail }));
    const samples = this.#db
      .prepare("SELECT ts_ms, metric, value FROM perf_sample WHERE ts_ms >= ? ORDER BY ts_ms")
      .all(sinceMs)
      .map((row) => SampleRow.parse(row))
      .map((row) => ({ tsMs: row.ts_ms, metric: row.metric, value: row.value }));
    return { runs, events, samples };
  }

  /** Drop settled runs, and events and samples, from before `beforeMs`. */
  prune(beforeMs: number): void {
    this.#db.transaction(() => {
      this.#db.prepare("DELETE FROM perf_sample WHERE ts_ms < ?").run(beforeMs);
      this.#db.prepare("DELETE FROM reliability_event WHERE ts_ms < ?").run(beforeMs);
      this.#db.prepare("DELETE FROM core_run WHERE started_ms < ? AND outcome != 'running' AND id NOT IN (SELECT run_id FROM perf_sample UNION SELECT run_id FROM reliability_event)").run(beforeMs);
    })();
  }

  close(): void {
    this.#db.close();
  }
}

/** What one model step cost Mermaide, not counting the provider (from the engine's `onModelStep`). */
export interface ModelStepSample {
  readonly overheadMs: number;
}

/** Where the idle sampler reads the process's CPU time and memory. Tests pass their own. */
export interface ProcessProbe {
  readonly nowMs: () => number;
  /** User plus system CPU time used so far, in microseconds. */
  readonly cpuMicros: () => number;
  readonly rssBytes: () => number;
}

export const processProbe: ProcessProbe = {
  nowMs: Date.now,
  cpuMicros: () => {
    const usage = process.cpuUsage();
    return usage.user + usage.system;
  },
  rssBytes: () => process.memoryUsage.rss(),
};

/** Turn states after which a turn isn't running anymore (it's done, or it waits for the user). */
const RESTING_TURN_STATES: ReadonlySet<string> = new Set(["completed", "failed", "interrupted", "awaiting_user", "awaiting_review"]);

export interface DogfoodRecorderOptions {
  readonly dataDir: string;
  /** The IDE window's session (MERMAIDE_DOGFOOD_SESSION). Without one, this run is its own session. */
  readonly sessionId: string | undefined;
  readonly pid: number;
  readonly version: string;
  readonly workspaceHash: string;
  /** Cleans an error message before it's stored (the Core passes its secret redactor). */
  readonly clean?: (text: string) => string;
  readonly probe?: ProcessProbe;
  readonly log?: (message: string, data: Record<string, unknown>) => void;
}

/**
 * One Core run's side of the dogfood record. It never throws into the Core: a write that fails
 * is logged and dropped, since the Core must work without dogfood.db.
 */
export class DogfoodRecorder {
  readonly runId: string;
  readonly sessionId: string;
  readonly #store: DogfoodStore;
  readonly #dataDir: string;
  readonly #lock: { readonly release: () => void };
  readonly #clean: (text: string) => string;
  readonly #probe: ProcessProbe;
  readonly #log: (message: string, data: Record<string, unknown>) => void;
  readonly #activeTurns = new Set<string>();
  #lastActivityMs = Number.NEGATIVE_INFINITY;
  #sampler: NodeJS.Timeout | undefined;
  #closed = false;

  private constructor(input: { readonly store: DogfoodStore; readonly runId: string; readonly sessionId: string; readonly lock: { readonly release: () => void }; readonly options: DogfoodRecorderOptions }) {
    this.#store = input.store;
    this.runId = input.runId;
    this.sessionId = input.sessionId;
    this.#lock = input.lock;
    this.#dataDir = input.options.dataDir;
    this.#clean = input.options.clean ?? ((text) => text);
    this.#probe = input.options.probe ?? processProbe;
    this.#log = input.options.log ?? (() => undefined);
  }

  /**
   * Open dogfood.db, record this run as running under its own run lock, and settle the runs of
   * Cores that died without shutting down. Returns the recorder and how many dead runs it found.
   */
  static start(options: DogfoodRecorderOptions): { readonly recorder: DogfoodRecorder; readonly crashedRuns: readonly string[] } {
    const probe = options.probe ?? processProbe;
    const store = DogfoodStore.open(dogfoodDbPath(options.dataDir));
    try {
      const now = probe.nowMs();
      const runId = `run_${timeSortableId(now)}`;
      const lock = acquireExclusiveLock(runLockPath(options.dataDir, runId));
      if (!lock) throw new Error(`The run lock for ${runId} is already held`);
      const sessionId = options.sessionId && /^[\w.:-]{1,100}$/.test(options.sessionId) ? options.sessionId : runId;
      store.startRun({ id: runId, sessionId, pid: options.pid, version: options.version, workspaceHash: options.workspaceHash, startedMs: now });
      const recorder = new DogfoodRecorder({ store, runId, sessionId, lock, options });
      const crashedRuns = recorder.#sweep();
      store.prune(now - DOGFOOD_RETENTION_MS);
      return { recorder, crashedRuns };
    } catch (error) {
      store.close();
      throw error;
    }
  }

  /** Mark every other run still "running" whose run lock is free (its Core is gone) as crashed. */
  #sweep(): string[] {
    const crashed: string[] = [];
    for (const id of this.#store.openRuns()) {
      if (id === this.runId) continue;
      const path = runLockPath(this.#dataDir, id);
      const lock = acquireExclusiveLock(path);
      if (!lock) continue;
      try {
        if (this.#store.finishRun(id, "crashed", this.#probe.nowMs(), `unclean exit: the Core stopped without shutting down (found by ${this.runId})`)) crashed.push(id);
      } finally {
        lock.release();
        removeLockFiles(path);
      }
    }
    return crashed;
  }

  /** Process start to handshake, in ms (R41.3). */
  recordStartup(ms: number): void {
    this.#sample("startup_ms", ms);
  }

  recordModelStep(sample: ModelStepSample): void {
    this.#sample("model_overhead_ms", sample.overheadMs);
  }

  /**
   * A turn ended `failed`. Internal errors ("Internal error: …", the engine's catch-all for bugs)
   * count against the session; provider and user errors and guard stops don't.
   */
  recordTurnFailure(input: { readonly turnId: string; readonly error: string | null; readonly stopped: boolean }): void {
    const internal = !input.stopped && input.error !== null && input.error.startsWith("Internal error:");
    this.#event(internal ? "turn_internal_error" : "turn_external_error", input.turnId, input.error ?? "no error message");
  }

  /** A `runtime.error` (a bug inside the engine) or `runtime.store_failure` event. */
  recordRuntimeFailure(input: { readonly kind: "runtime_error" | "store_failure"; readonly turnId: string | null; readonly detail: string }): void {
    this.#event(input.kind, input.turnId, input.detail);
  }

  /** An uncaught exception or unhandled rejection is about to end the process. Synchronous, so it lands before exit. */
  recordCrash(error: unknown): void {
    if (this.#closed) return;
    const detail = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
    this.#write(() => this.#store.finishRun(this.runId, "crashed", this.#probe.nowMs(), `uncaught: ${this.#cleanDetail(detail)}`));
  }

  /**
   * Take in one engine event: every event marks the Core busy; a turn that ends `failed` and the
   * engine's `runtime.error` and `runtime.store_failure` are recorded. `failedTurn` looks up the
   * stored error of a failed turn (the event doesn't carry it).
   */
  observe(event: { readonly type: string; readonly data: unknown }, failedTurn: (turnId: string) => { readonly error: string | null; readonly stopped: boolean } | undefined): void {
    this.noteEvent(event);
    switch (event.type) {
      case "turn.state": {
        const data = z.object({ turnId: z.string(), to: z.string() }).safeParse(event.data);
        if (!data.success || data.data.to !== "failed") return;
        const turn = failedTurn(data.data.turnId);
        this.recordTurnFailure({ turnId: data.data.turnId, error: turn?.error ?? null, stopped: turn?.stopped ?? false });
        return;
      }
      case "runtime.error":
      case "runtime.store_failure": {
        const data = z.object({ turnId: z.string().nullable(), message: z.string() }).safeParse(event.data);
        if (!data.success) return;
        this.recordRuntimeFailure({ kind: event.type === "runtime.error" ? "runtime_error" : "store_failure", turnId: data.data.turnId, detail: data.data.message });
        return;
      }
      default:
        return;
    }
  }

  /** Any engine event: the Core isn't idle. Turn states also keep the set of running turns. */
  noteEvent(event: { readonly type: string; readonly data: unknown }): void {
    this.#lastActivityMs = this.#probe.nowMs();
    if (event.type !== "turn.state") return;
    const data = z.object({ turnId: z.string(), to: z.string() }).safeParse(event.data);
    if (!data.success) return;
    if (RESTING_TURN_STATES.has(data.data.to)) this.#activeTurns.delete(data.data.turnId);
    else this.#activeTurns.add(data.data.turnId);
  }

  /**
   * Sample CPU and memory every `intervalMs`. A window counts as idle when no engine event
   * happened in it and no turn was running (R41.6); only idle windows are recorded. The timer
   * is unref'd, so it never keeps the process alive.
   */
  startIdleSampler(intervalMs: number): void {
    clearInterval(this.#sampler);
    let windowStart = this.#probe.nowMs();
    let cpuAtStart = this.#probe.cpuMicros();
    this.#sampler = setInterval(() => {
      const now = this.#probe.nowMs();
      const cpu = this.#probe.cpuMicros();
      const elapsedMs = now - windowStart;
      const idle = this.#activeTurns.size === 0 && this.#lastActivityMs < windowStart;
      if (idle && elapsedMs > 0 && !this.#closed) {
        const cpuPct = Math.max(0, ((cpu - cpuAtStart) / 1000 / elapsedMs) * 100);
        const rssMb = this.#probe.rssBytes() / (1024 * 1024);
        this.#write(() =>
          this.#store.recordSamples([
            { runId: this.runId, tsMs: now, metric: "idle_cpu_pct", value: cpuPct },
            { runId: this.runId, tsMs: now, metric: "rss_mb", value: rssMb },
          ]),
        );
      }
      windowStart = now;
      cpuAtStart = cpu;
    }, intervalMs);
    this.#sampler.unref();
  }

  /** The Core is shutting down cleanly. */
  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    clearInterval(this.#sampler);
    this.#write(() => this.#store.finishRun(this.runId, "clean", this.#probe.nowMs(), null));
    this.#store.close();
    this.#lock.release();
    removeLockFiles(runLockPath(this.#dataDir, this.runId));
  }

  #sample(metric: PerfMetric, value: number): void {
    if (this.#closed || !Number.isFinite(value) || value < 0) return;
    this.#write(() => this.#store.recordSample({ runId: this.runId, tsMs: this.#probe.nowMs(), metric, value }));
  }

  #event(kind: ReliabilityKind, turnId: string | null, detail: string): void {
    if (this.#closed) return;
    const now = this.#probe.nowMs();
    this.#write(() => this.#store.recordEvent({ id: `rel_${timeSortableId(now)}`, tsMs: now, runId: this.runId, sessionId: this.sessionId, kind, turnId, detail: this.#cleanDetail(detail) }));
  }

  #cleanDetail(text: string): string {
    let cleaned: string;
    try {
      cleaned = this.#clean(text);
    } catch {
      cleaned = "(detail dropped: it couldn't be checked for secrets)";
    }
    return cleaned.length > DETAIL_CHARS ? `${cleaned.slice(0, DETAIL_CHARS - 1)}…` : cleaned;
  }

  #write(run: () => unknown): void {
    try {
      run();
    } catch (error) {
      this.#log("dogfood.db write failed; this record is lost", { err: error, runId: this.runId });
    }
  }
}

const IdeLine = z.object({
  v: z.literal(1),
  at: z.number().int().nonnegative(),
  session: z.string().min(1).max(100),
  kind: z.enum(["window_start", "window_end", "core_exit", "core_failed", "extension_error"] satisfies [IdeEventKind, ...IdeEventKind[]]),
  detail: z.string().max(2000).default(""),
});

/** Parse the IDE's JSONL record. Lines that don't parse are counted, not fatal. */
export function parseIdeLog(text: string, sinceMs = 0): { readonly records: IdeRecord[]; readonly malformed: number } {
  const records: IdeRecord[] = [];
  let malformed = 0;
  for (const line of text.split("\n")) {
    if (line.trim() === "") continue;
    let json: unknown;
    try {
      json = JSON.parse(line);
    } catch {
      malformed += 1;
      continue;
    }
    const parsed = IdeLine.safeParse(json);
    if (!parsed.success) {
      malformed += 1;
      continue;
    }
    if (parsed.data.at >= sinceMs) records.push({ atMs: parsed.data.at, sessionId: parsed.data.session, kind: parsed.data.kind, detail: parsed.data.detail });
  }
  return { records, malformed };
}

export interface DogfoodData {
  readonly runs: readonly RunRecord[];
  readonly events: readonly ReliabilityRecord[];
  readonly samples: readonly PerfSample[];
  readonly ide: readonly IdeRecord[];
  readonly malformedIdeLines: number;
}

/** Read both halves of the record from a data dir. A missing dogfood.db or ide.jsonl reads as empty; nothing is created. */
export function readDogfoodData(dataDir: string, sinceMs: number): DogfoodData {
  const dbPath = dogfoodDbPath(dataDir);
  let core: ReturnType<DogfoodStore["read"]> = { runs: [], events: [], samples: [] };
  if (existsSync(dbPath)) {
    const store = DogfoodStore.open(dbPath);
    try {
      core = store.read(sinceMs);
    } finally {
      store.close();
    }
  }
  const idePath = ideLogPath(dataDir);
  const ide = existsSync(idePath) ? parseIdeLog(readFileSync(idePath, "utf8"), sinceMs) : { records: [], malformed: 0 };
  return { ...core, ide: ide.records, malformedIdeLines: ide.malformed };
}
