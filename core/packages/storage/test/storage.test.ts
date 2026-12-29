import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Attention, AttentionId, Session, SessionId, TurnId, TurnStop } from "@mermaide/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { coreMigrations, createAttentionStore, DatabaseTooNewError, createSessionStore, createTodoStore, createTurnStore, migrate, openDatabase, type Migration } from "../src/index.ts";

const dirs: string[] = [];
const tempDb = () => {
  const dir = mkdtempSync(join(tmpdir(), "mermaide-storage-"));
  dirs.push(dir);
  return join(dir, "nested", "core.db");
};
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const session = (id: string, createdAt: string) =>
  Session.parse({ id, title: "t", titleSource: "user", type: "vibe", mode: "autopilot", status: "idle", pinned: false, model: null, effort: null, agent: "build", createdAt, updatedAt: createdAt });

describe("openDatabase", () => {
  it("creates missing folders and uses WAL mode with foreign keys on", () => {
    const db = openDatabase(tempDb());
    expect(db.pragma("journal_mode", { simple: true })).toBe("wal");
    expect(db.pragma("foreign_keys", { simple: true })).toBe(1);
    db.close();
  });
  it("closes a file that isn't a database instead of keeping it open", () => {
    const path = tempDb();
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, "not a database ".repeat(20));
    // POSIX: this process's open descriptors; Windows: a file still open can't be removed.
    const openFds = () => (process.platform === "win32" ? 0 : readdirSync("/dev/fd").length);
    const before = openFds();
    expect(() => openDatabase(path)).toThrow(/not a database/);
    expect(openFds()).toBe(before);
    rmSync(path);
  });
});

describe("migrate", () => {
  it("applies every migration once and nothing on the second run", () => {
    const path = tempDb();
    const first = openDatabase(path);
    const all = coreMigrations.map((m) => m.version);
    expect(migrate(first)).toEqual({ applied: all, current: all.length });
    first.close();
    const second = openDatabase(path);
    expect(migrate(second)).toEqual({ applied: [], current: all.length });
    second.close();
  });

  it("refuses a database newer than this Core", () => {
    const db = openDatabase(":memory:");
    const next = coreMigrations.length + 1;
    const future: Migration[] = [...coreMigrations, { version: next, name: "future", sql: "CREATE TABLE future (x TEXT) STRICT;" }];
    migrate(db, future);
    expect(() => migrate(db, coreMigrations)).toThrow(DatabaseTooNewError);
    expect(() => migrate(db, coreMigrations)).toThrow(`The database is at schema version ${next}, newer than this build of Mermaide supports (${coreMigrations.length})`);
  });

  it.each(["upgrade", "install"])("applies each migration once when several processes migrate the same file at the same time (%s)", async (mode) => {
    const path = tempDb();
    const worker = join(dirname(fileURLToPath(import.meta.url)), "support", "migrate-worker.ts");
    const run = () =>
      new Promise<{ code: number | null; stderr: string }>((resolve) => {
        const child = spawn(process.execPath, [worker, path, mode], { stdio: ["ignore", "ignore", "pipe"] });
        let stderr = "";
        child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
        child.on("exit", (code) => resolve({ code, stderr }));
      });
    const results = await Promise.all([run(), run(), run(), run()]);
    expect(results).toEqual(results.map(() => ({ code: 0, stderr: "" })));
    const db = openDatabase(path);
    expect(db.prepare("SELECT version FROM schema_migrations ORDER BY version").pluck().all()).toEqual([1, 2, 3]);
    expect(db.prepare("SELECT COUNT(*) FROM slow").pluck().get()).toBe(200_000);
    db.close();
  }, 30_000);

  it("rejects gaps in migration numbering", () => {
    const db = openDatabase(":memory:");
    expect(() => migrate(db, [{ version: 2, name: "x", sql: "" }])).toThrow("found 2 at position 1");
  });

  it("rolls back a failing migration together with its bookkeeping row", () => {
    const db = openDatabase(":memory:");
    const broken: Migration[] = [...coreMigrations, { version: coreMigrations.length + 1, name: "broken", sql: "CREATE TABLE ok (x TEXT) STRICT; NOT VALID SQL;" }];
    expect(() => migrate(db, broken)).toThrow();
    expect(db.prepare("SELECT MAX(version) AS v FROM schema_migrations").get()).toEqual({ v: coreMigrations.length });
    expect(db.prepare("SELECT name FROM sqlite_master WHERE name = 'ok'").get()).toBeUndefined();
  });
});

describe("acquireExclusiveLock", () => {
  it("gives a lock to exactly one of several processes asking at the same instant (task 1.6)", async () => {
    // Each round, six processes ask for a fresh lock within a fraction of a millisecond. Before
    // the fix, a lock that had to go from a shared to an exclusive file lock could refuse every
    // one of them (each saw the others' shared lock), in about half the rounds: six Cores
    // started at once, and none ran. A round with two holders would be two Cores on one database.
    const dir = mkdtempSync(join(tmpdir(), "mermaide-lock-"));
    dirs.push(dir);
    const worker = join(dirname(fileURLToPath(import.meta.url)), "support", "lock-worker.ts");
    const rounds = 20;
    const workers = Array.from({ length: 6 }, () => {
      const child = spawn(process.execPath, [worker, dir, String(rounds), "40"], { stdio: ["pipe", "pipe", "pipe"] });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString()));
      child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
      const exited = new Promise<number | null>((resolve) => child.on("exit", (code) => resolve(code)));
      const line = (index: number) =>
        new Promise<string>((resolve, reject) => {
          const check = () => {
            const lines = stdout.split("\n");
            if (lines.length > index + 1) resolve(lines[index] ?? "");
          };
          child.stdout.on("data", check);
          void exited.then(() => reject(new Error(`lock worker exited: ${stderr}`)));
          check();
        });
      return { child, line, exited };
    });
    try {
      // Start the rounds once every process has loaded, so they all take part in every round.
      expect(await Promise.all(workers.map((w) => w.line(0)))).toEqual(workers.map(() => "ready"));
      const start = Date.now() + 100;
      for (const w of workers) w.child.stdin.write(`${start}\n`);
      const got = (await Promise.all(workers.map((w) => w.line(1)))).map((line) => z.array(z.boolean()).length(rounds).parse(JSON.parse(line)));
      const holders = Array.from({ length: rounds }, (_, round) => got.filter((rounds) => rounds[round]).length);
      expect(holders).toEqual(holders.map(() => 1));
    } finally {
      for (const w of workers) w.child.stdin.end();
      await Promise.all(workers.map((w) => w.exited));
    }
  }, 30_000);
});

describe("session store", () => {
  it("round-trips sessions and lists newest first", () => {
    const db = openDatabase(":memory:");
    migrate(db);
    const store = createSessionStore(db);
    const older = session("ses_00000000000000000000000001", "2026-09-26T10:00:00.000Z");
    const newer = session("ses_00000000000000000000000002", "2026-09-26T11:00:00.000Z");
    store.insert(older);
    store.insert(newer);
    expect(store.get(older.id)).toEqual(older);
    expect(store.list().map((s) => s.id)).toEqual([newer.id, older.id]);
    expect(store.get(Session.shape.id.parse("ses_0000000000000000000000000z"))).toBeUndefined();
  });

  it("refuses a corrupt row instead of returning it", () => {
    const db = openDatabase(":memory:");
    migrate(db);
    db.prepare("INSERT INTO sessions (id, title, type, mode, status, created_at, updated_at) VALUES ('ses_00000000000000000000000003', 't', 'nonsense', 'autopilot', 'idle', 'x', 'y')").run();
    expect(() => createSessionStore(db).list()).toThrow(/corrupt session row ses_00000000000000000000000003/);
  });
});

describe("migration 5 (session controls, task 3.2)", () => {
  it("keeps existing sessions, marks named ones as user titles, and indexes what's already stored for search", () => {
    const db = openDatabase(":memory:");
    migrate(db, coreMigrations.slice(0, 4));
    const at = "2026-09-26T12:00:00.000Z";
    db.prepare("INSERT INTO sessions (id, title, type, mode, status, created_at, updated_at) VALUES (?, ?, 'vibe', 'autopilot', 'idle', ?, ?)").run("ses_00000000000000000000000001", "New session", at, at);
    db.prepare("INSERT INTO sessions (id, title, type, mode, status, created_at, updated_at) VALUES (?, ?, 'vibe', 'autopilot', 'idle', ?, ?)").run("ses_00000000000000000000000002", "Named by the CLI", at, at);
    db.prepare("INSERT INTO turns (id, session_id, ordinal, state, prompt, request_fingerprint, created_at, updated_at) VALUES (?, ?, 1, 'completed', ?, 'f', ?, ?)").run("trn_00000000000000000000000001", "ses_00000000000000000000000001", "Why is the tokenizer slow?", at, at);
    const reply = JSON.stringify([{ type: "text", text: "It copies every buffer." }, { type: "tool-call", callId: "c", name: "read", args: {} }]);
    db.prepare("INSERT INTO messages (session_id, ordinal, turn_id, role, content, created_at) VALUES (?, 1, ?, 'assistant', ?, ?)").run("ses_00000000000000000000000001", "trn_00000000000000000000000001", reply, at);

    expect(migrate(db, coreMigrations.slice(0, 5)).applied).toEqual([5]);
    // The session store reads rewinds too (migration 8).
    migrate(db);
    const store = createSessionStore(db);
    expect(store.list().map((session) => [session.title, session.titleSource, session.agent, session.pinned])).toEqual([
      ["Named by the CLI", "user", "build", false],
      ["New session", "default", "build", false],
    ]);
    expect(store.searchMessages('"tokenizer"', 10).map((match) => [match.turnId, match.role])).toEqual([["trn_00000000000000000000000001", "user"]]);
    expect(store.searchMessages('"buffer"*', 10).map((match) => match.role)).toEqual(["assistant"]);
  });
});

describe("attention cards (migration 6, task 3.3)", () => {
  const at = "2026-09-27T09:00:00.000Z";
  const card = (id: string, sessionId: string) =>
    Attention.parse({
      id,
      sessionId,
      turnId: null,
      kind: "budget",
      status: "pending",
      summary: "The daily budget would be passed.",
      options: [{ id: "raise", label: "Raise the limit" }, { id: "stop", label: "Stop" }],
      allowText: false,
      answer: null,
      detail: { budgetId: "daily", scope: "user", limitUsd: 5, spentUsd: 4.9, projectedUsd: 5.2 },
      createdAt: at,
      resolvedAt: null,
    });

  it("stores a card once per source, lists pending ones oldest first, and resolves each only once", () => {
    const db = openDatabase(":memory:");
    migrate(db);
    const sessions = createSessionStore(db);
    sessions.insert(session("ses_00000000000000000000000001", at));
    sessions.insert(session("ses_00000000000000000000000002", at));
    const store = createAttentionStore(db);
    const first = card(`att_${"1".repeat(32)}`, "ses_00000000000000000000000001");
    const second = card(`att_${"2".repeat(32)}`, "ses_00000000000000000000000002");
    expect(store.insertAttention({ attention: first, source: "budget:daily:1" })).toBe(true);
    // The same ask raised again (a retry, a recovery pass) doesn't make a second card.
    expect(store.insertAttention({ attention: { ...first, id: AttentionId.parse(`att_${"9".repeat(32)}`) }, source: "budget:daily:1" })).toBe(false);
    expect(store.insertAttention({ attention: second, source: "budget:daily:2" })).toBe(true);
    expect(store.attentionBySource("budget:daily:1")).toEqual(first);
    expect(store.listAttention({ pending: true }).map((entry) => entry.id)).toEqual([first.id, second.id]);
    expect(store.listAttention({ pending: true, sessionId: second.sessionId })).toEqual([second]);

    expect(store.resolveAttention({ id: first.id, status: "answered", answer: { optionId: "raise", text: null }, at })).toBe(true);
    expect(store.resolveAttention({ id: first.id, status: "cancelled", answer: null, at })).toBe(false);
    expect(store.getAttention(first.id)).toMatchObject({ status: "answered", answer: { optionId: "raise", text: null }, resolvedAt: at });
    expect(store.listAttention({ pending: true }).map((entry) => entry.id)).toEqual([second.id]);
    expect(store.listAttention({}).map((entry) => entry.id)).toEqual([first.id, second.id]);
  });
});

describe("turn stops (migration 7, task 3.4)", () => {
  it("keeps older turns without a stop, and saves a stop with the transition that ends a turn", () => {
    const db = openDatabase(":memory:");
    migrate(db, coreMigrations.slice(0, 6));
    const at = "2026-09-27T10:00:00.000Z";
    db.prepare("INSERT INTO sessions (id, title, type, mode, status, created_at, updated_at) VALUES (?, 't', 'vibe', 'autopilot', 'idle', ?, ?)").run("ses_00000000000000000000000001", at, at);
    db.prepare("INSERT INTO turns (id, session_id, ordinal, state, prompt, request_fingerprint, created_at, updated_at) VALUES (?, ?, 1, 'completed', 'old', 'f', ?, ?)").run("trn_00000000000000000000000001", "ses_00000000000000000000000001", at, at);
    expect(migrate(db, coreMigrations.slice(0, 7)).applied).toEqual([7]);
    migrate(db);
    const turns = createTurnStore(db);
    expect(turns.getTurn(TurnId.parse("trn_00000000000000000000000001"))?.stop).toBeNull();

    const id = TurnId.parse("trn_00000000000000000000000002");
    turns.insertTurn({ id, sessionId: SessionId.parse("ses_00000000000000000000000001"), ordinal: 2, state: "calling_model", prompt: "go", operationKey: null, requestFingerprint: "f", step: 30, error: null, agent: "build", model: null, effort: null, attachments: [], createdAt: at, updatedAt: at, endedAt: null });
    const stop = TurnStop.parse({ kind: "loop_guard", guard: "read_only_churn", readOnlyStreak: 30, tool: null, detail: "30 read-only tool calls in a row", summary: { modelCalls: 30, toolCalls: 29, readOnlyCalls: 29, tools: [{ name: "read", calls: 29 }], editedFiles: [], editedFileCount: 0 } });
    turns.transition({ turnId: id, from: "calling_model", to: "failed", at, error: "Stopped: 30 read-only calls without progress.", endedAt: at, stop });
    expect(turns.getTurn(id)).toMatchObject({ state: "failed", error: "Stopped: 30 read-only calls without progress.", stop });
  });
});
describe("checkpoints and rewinds (migration 8, task 3.5)", () => {
  it("keeps older turns shown, stores checkpoints and review bases, and hides rewound turns from history until undone", () => {
    const db = openDatabase(":memory:");
    migrate(db, coreMigrations.slice(0, 7));
    const at = "2026-09-27T11:00:00.000Z";
    const sessionId = SessionId.parse("ses_00000000000000000000000001");
    db.prepare("INSERT INTO sessions (id, title, type, mode, status, created_at, updated_at) VALUES (?, 't', 'vibe', 'autopilot', 'idle', ?, ?)").run(sessionId, at, at);
    db.prepare("INSERT INTO turns (id, session_id, ordinal, state, prompt, request_fingerprint, created_at, updated_at) VALUES (?, ?, 1, 'completed', 'first', 'f', ?, ?)").run("trn_00000000000000000000000001", sessionId, at, at);
    expect(migrate(db).applied).toEqual([8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19]);
    const turns = createTurnStore(db);
    const sessions = createSessionStore(db);
    const first = TurnId.parse("trn_00000000000000000000000001");
    const second = TurnId.parse("trn_00000000000000000000000002");
    expect(turns.getTurn(first)?.revertedBy).toBeNull();
    turns.insertTurn({ id: second, sessionId, ordinal: 2, state: "completed", prompt: "second", operationKey: null, requestFingerprint: "f", step: 1, error: null, agent: "build", model: null, effort: null, attachments: [], createdAt: at, updatedAt: at, endedAt: at });
    turns.appendMessage({ sessionId, turnId: first, message: { role: "user", content: [{ type: "text", text: "first" }] }, at });
    turns.appendMessage({ sessionId, turnId: second, message: { role: "user", content: [{ type: "text", text: "second" }] }, at });

    turns.insertCheckpoint({ turnId: second, sessionId, tree: "a".repeat(40), createdAt: at });
    turns.insertCheckpoint({ turnId: second, sessionId, tree: "b".repeat(40), createdAt: at });
    expect(turns.getCheckpoint(second)?.tree).toBe("a".repeat(40));
    turns.setReviewBase({ turnId: second, path: "a.txt", content: Buffer.from("kept"), at });
    turns.setReviewBase({ turnId: second, path: "gone.txt", content: null, at });
    turns.setReviewBase({ turnId: second, path: "a.txt", content: Buffer.from("kept again"), at });
    expect(turns.reviewBases(second).map((base) => [base.path, base.content?.toString("utf8") ?? null])).toEqual([
      ["a.txt", "kept again"],
      ["gone.txt", null],
    ]);
    turns.recordHunkDecision({ turnId: second, hunkId: "h_00000000000000000001", path: "a.txt", decision: "rejected", at });
    expect(turns.hunkDecisions(second)).toHaveLength(1);

    const revert = { id: "rev_1", sessionId, turnId: second, safetyTree: "c".repeat(40), files: ["a.txt"], createdAt: at };
    turns.putRevert(revert);
    turns.markReverted([second], revert.id);
    expect(turns.history(sessionId).map((message) => message.content)).toEqual([[{ type: "text", text: "first" }]]);
    expect(turns.storedMessages(sessionId).map((message) => message.turnId)).toEqual([first]);
    expect(sessions.get(sessionId)?.revert).toEqual({ turnId: second, files: ["a.txt"], createdAt: at });
    turns.undoRevert(revert);
    expect(turns.history(sessionId)).toHaveLength(2);
    expect(sessions.get(sessionId)?.revert).toBeNull();

    // A committed rewind keeps its turns hidden for good.
    turns.putRevert(revert);
    turns.markReverted([second], revert.id);
    expect(turns.commitRevert(sessionId)).toBe(true);
    expect(turns.commitRevert(sessionId)).toBe(false);
    expect(turns.getTurn(second)?.revertedBy).toBe("rev_1");
    expect(turns.history(sessionId)).toHaveLength(1);
  });
});

describe("subagent sessions and todo lists (migration 9, task 3.9)", () => {
  it("links a child session to its parent and call, and keeps one todo list per session", () => {
    const db = openDatabase(":memory:");
    migrate(db);
    const sessions = createSessionStore(db);
    const todos = createTodoStore(db);
    const parent = session("ses_00000000000000000000000001", "2026-09-27T11:00:00.000Z");
    sessions.insert(parent);
    const child = Session.parse({ ...session("ses_00000000000000000000000002", "2026-09-27T11:01:00.000Z"), parent: { sessionId: parent.id, toolCallId: "tc_1" } });
    sessions.insert(child);
    expect(sessions.get(child.id)?.parent).toEqual({ sessionId: parent.id, toolCallId: "tc_1" });
    expect(sessions.get(parent.id)?.parent).toBeNull();
    expect(sessions.childOf("tc_1")?.id).toBe(child.id);
    expect(sessions.childOf("tc_2")).toBeUndefined();
    // One child per call.
    expect(() => sessions.insert({ ...child, id: SessionId.parse("ses_00000000000000000000000003") })).toThrow();

    expect(todos.get(parent.id)).toBeUndefined();
    todos.set(parent.id, [{ id: "1", content: "a", status: "pending" }], "2026-09-27T11:02:00.000Z");
    todos.set(parent.id, [{ id: "1", content: "a", status: "completed" }, { id: "2", content: "b", status: "in_progress" }], "2026-09-27T11:03:00.000Z");
    expect(todos.get(parent.id)).toEqual({ items: [{ id: "1", content: "a", status: "completed" }, { id: "2", content: "b", status: "in_progress" }], updatedAt: "2026-09-27T11:03:00.000Z" });
  });
});
