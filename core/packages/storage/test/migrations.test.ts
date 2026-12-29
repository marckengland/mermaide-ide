// Task 4.10 (R52.2): the workspace database's numbered migrations, upgraded from every earlier
// version. Each fixture is a real file database built by running the migrations up to N and
// writing rows at that version; upgrading it must keep the rows, back it up first to
// `core.db.bak-N` (only the newest few kept), and refuse a database from a newer Mermaide.
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { verifyWindowsPrivatePath } from "../src/windows-privacy.ts";
import { grantWindowsReadToEveryone, revokeWindowsReadFromEveryone } from "./support/windows-acl.ts";
import { coreMigrations, databaseBackupPath, DatabaseTooNewError, DEFAULT_BACKUPS_KEPT, initializeWorkspaceDatabase, migrate, openDatabase, type Migration } from "../src/index.ts";

const dirs: string[] = [];
const tempDb = () => {
  const dir = mkdtempSync(join(tmpdir(), "mermaide-migrations-"));
  dirs.push(dir);
  return join(dir, "core.db");
};
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const LATEST = coreMigrations.length;
const at = "2026-01-02T03:04:05.000Z";

/** The schema version recorded in a database file, read without migrating it. */
function versionOf(file: string): number {
  const db = new Database(file, { readonly: true });
  try {
    return Number(db.prepare("SELECT COALESCE(MAX(version), 0) FROM schema_migrations").pluck().get());
  } finally {
    db.close();
  }
}

/**
 * A core.db at version `n`, with rows written the way that version stored them: a session (v1),
 * and from v2 a turn with its user message. Closed, like a database a released build left behind.
 */
function fixtureAt(n: number): string {
  const file = tempDb();
  const db = openDatabase(file);
  migrate(db, coreMigrations.slice(0, n));
  db.prepare("INSERT INTO sessions (id, title, type, mode, status, created_at, updated_at) VALUES ('s1', 'Fix the login bug', 'vibe', 'autopilot', 'idle', ?, ?)").run(at, at);
  if (n >= 2) {
    db.prepare("INSERT INTO turns (id, session_id, ordinal, state, prompt, request_fingerprint, created_at, updated_at) VALUES ('t1', 's1', 0, 'completed', 'why does login fail?', 'fp', ?, ?)").run(at, at);
    db.prepare("INSERT INTO messages (session_id, ordinal, turn_id, role, content, created_at) VALUES ('s1', 0, 't1', 'user', ?, ?)").run(JSON.stringify([{ type: "text", text: "why does login fail?" }]), at);
  }
  db.close();
  return file;
}

describe("first workspace startup", () => {
  it("rolls back a partially installed schema on disk exhaustion and retries durably", () => {
    const file = tempDb();
    const limited = openDatabase(file);
    try {
      limited.pragma("max_page_count = 16");
      expect(() => initializeWorkspaceDatabase(limited)).toThrow(expect.objectContaining({ code: "SQLITE_FULL" }));
      expect(limited.inTransaction).toBe(false);
    } finally { limited.close(); }

    const retry = openDatabase(file);
    try {
      expect(retry.prepare("SELECT name FROM sqlite_schema").all()).toEqual([]);
      expect(retry.pragma("synchronous", { simple: true })).toBe(2);
      expect(initializeWorkspaceDatabase(retry)).toEqual({ current: LATEST, applied: coreMigrations.map(step => step.version) });
      expect(retry.pragma("synchronous", { simple: true })).toBe(2);
    } finally { retry.close(); }
    expect(versionOf(file)).toBe(LATEST);
    const reopened = openDatabase(file);
    try { expect(initializeWorkspaceDatabase(reopened)).toEqual({ current: LATEST, applied: [] }); }
    finally { reopened.close(); }
  });

  it("keeps the backup and version checks when a schema already exists", () => {
    const file = fixtureAt(3);
    const db = openDatabase(file);
    try {
      const report = initializeWorkspaceDatabase(db);
      expect(report.backup).toBe(databaseBackupPath(file, 3));
      expect(versionOf(report.backup!)).toBe(3);
      db.prepare("INSERT INTO schema_migrations VALUES (?, 'future', ?)").run(LATEST + 1, at);
      expect(() => initializeWorkspaceDatabase(db)).toThrow(DatabaseTooNewError);
    } finally { db.close(); }
  });
});

describe("upgrading core.db from every earlier version", () => {
  for (let n = 1; n < LATEST; n += 1) {
    it(`upgrades a version-${n} database to ${LATEST}, keeping its rows, after backing it up to core.db.bak-${n}`, () => {
      const file = fixtureAt(n);
      const db = openDatabase(file);
      const report = migrate(db);
      expect(report).toEqual({ applied: coreMigrations.slice(n).map((migration) => migration.version), current: LATEST, backup: databaseBackupPath(file, n) });
      expect(versionOf(file)).toBe(LATEST);

      // The rows written at version n are all there, with the later columns' defaults. Migration 5
      // marks an existing session's changed title as the user's.
      expect(db.prepare("SELECT id, title, title_source, pinned, agent, parent_session_id FROM sessions").all()).toEqual([{ id: "s1", title: "Fix the login bug", title_source: n < 5 ? "user" : "default", pinned: 0, agent: "build", parent_session_id: null }]);
      if (n >= 2) {
        expect(db.prepare("SELECT id, prompt, agent, attachments, stop, reverted_by FROM turns").all()).toEqual([{ id: "t1", prompt: "why does login fail?", agent: "build", attachments: "[]", stop: null, reverted_by: null }]);
        expect(db.prepare("SELECT COUNT(*) FROM messages").pluck().get()).toBe(1);
        // Migration 5 filled the search index from what was already stored (from v5 on, the store writes it).
        if (n < 5) expect(db.prepare("SELECT turn_id FROM message_search WHERE message_search MATCH 'login'").pluck().all()).toEqual(["t1"]);
      }
      db.close();

      // The backup is the database as it was: version n, same rows, private to the user.
      const backup = databaseBackupPath(file, n);
      expect(versionOf(backup)).toBe(n);
      const copy = new Database(backup, { readonly: true });
      expect(copy.prepare("SELECT id, title FROM sessions").all()).toEqual([{ id: "s1", title: "Fix the login bug" }]);
      if (n >= 2) expect(copy.prepare("SELECT id FROM turns").pluck().all()).toEqual(["t1"]);
      copy.close();
      if (process.platform === "win32") expect(() => verifyWindowsPrivatePath(backup, false)).not.toThrow();
      else expect(statSync(backup).mode & 0o777).toBe(0o600);
      expect(readdirSync(join(file, "..")).filter((name) => name.includes(".tmp"))).toEqual([]);
    });
  }

  it("takes no backup of a new database, an up-to-date one, or an in-memory one", () => {
    const file = tempDb();
    const db = openDatabase(file);
    expect(migrate(db).backup).toBeUndefined();
    expect(migrate(db)).toEqual({ applied: [], current: LATEST });
    db.close();
    expect(readdirSync(join(file, "..")).filter((name) => name.includes(".bak-"))).toEqual([]);
    const memory = openDatabase(":memory:");
    migrate(memory, coreMigrations.slice(0, 3));
    expect(migrate(memory).backup).toBeUndefined();
    memory.close();
  });

  it("keeps only the newest backups when a database is upgraded one release at a time", () => {
    const file = fixtureAt(1);
    for (let n = 2; n <= LATEST; n += 1) {
      const db = openDatabase(file);
      expect(migrate(db, coreMigrations.slice(0, n)).backup).toBe(databaseBackupPath(file, n - 1));
      db.close();
    }
    const backups = readdirSync(join(file, "..")).filter((name) => /^core\.db\.bak-\d+$/.test(name));
    expect(backups.sort()).toEqual(Array.from({ length: DEFAULT_BACKUPS_KEPT }, (_, index) => `core.db.bak-${LATEST - 1 - index}`).sort());

    // `keep` changes how many stay; `backup: false` takes none.
    const other = fixtureAt(1);
    const db = openDatabase(other);
    migrate(db, coreMigrations.slice(0, 2), { backup: { keep: 1 } });
    migrate(db, coreMigrations.slice(0, 3), { backup: { keep: 1 } });
    migrate(db, coreMigrations.slice(0, 4), { backup: false });
    db.close();
    expect(readdirSync(join(other, "..")).filter((name) => name.includes(".bak-"))).toEqual(["core.db.bak-2"]);
  });

  it.skipIf(process.platform !== "win32")("refuses a broadly readable backup before migrating or replacing its contents", () => {
    const file = fixtureAt(3), backup = databaseBackupPath(file, 3);
    const db = openDatabase(file);
    try {
      db.prepare("VACUUM INTO ?").run(backup);
      const original = readFileSync(backup);
      grantWindowsReadToEveryone(backup);
      try {
        expect(() => migrate(db)).toThrow(/private|ACL/);
        expect(versionOf(file)).toBe(3);
        expect(readFileSync(backup)).toEqual(original);
      } finally { revokeWindowsReadFromEveryone(backup); }
    } finally { db.close(); }
  });

  it("replaces a stale backup of the same version with a fresh one", () => {
    const file = fixtureAt(3);
    const first = openDatabase(file);
    migrate(first, coreMigrations.slice(0, 3));
    first.close();
    // A backup left at bak-3 by an earlier run that didn't finish, from before a row was added.
    const early = openDatabase(file);
    early.prepare("VACUUM INTO ?").run(databaseBackupPath(file, 3));
    early.prepare("INSERT INTO sessions (id, title, type, mode, status, created_at, updated_at) VALUES ('s2', 'Later', 'vibe', 'autopilot', 'idle', ?, ?)").run(at, at);
    migrate(early);
    early.close();
    const copy = new Database(databaseBackupPath(file, 3), { readonly: true });
    expect(copy.prepare("SELECT id FROM sessions ORDER BY id").pluck().all()).toEqual(["s1", "s2"]);
    copy.close();
  });
});

describe("a database from a newer Mermaide", () => {
  it("is refused with a clear error, and left unchanged with no backup", () => {
    const file = tempDb();
    const future: Migration[] = [...coreMigrations, { version: LATEST + 1, name: "future", sql: "CREATE TABLE future (x TEXT) STRICT;" }];
    const writer = openDatabase(file);
    migrate(writer, future);
    writer.close();
    const before = readFileSync(file);

    const db = openDatabase(file);
    let error: unknown;
    try {
      migrate(db);
    } catch (caught) {
      error = caught;
    }
    db.close();
    expect(error).toBeInstanceOf(DatabaseTooNewError);
    expect(error).toMatchObject({ version: LATEST + 1, supported: LATEST, path: file });
    expect(String(error)).toContain(`${file} is at schema version ${LATEST + 1}, newer than this build of Mermaide supports (${LATEST})`);
    expect(versionOf(file)).toBe(LATEST + 1);
    expect(readFileSync(file).equals(before)).toBe(true);
    expect(existsSync(databaseBackupPath(file, LATEST + 1))).toBe(false);
    expect(readdirSync(join(file, "..")).filter((name) => name.includes(".bak-"))).toEqual([]);
  });
});
