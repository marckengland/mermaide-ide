// Task 4.10 (R52.2): telemetry.db and dogfood.db use @mermaide/storage's numbered migrations.
// Both are at migration 1, so the only earlier version is a new file (nothing to back up). The
// upgrade path is still checked end to end: a real version-1 file with rows written by the real
// store, then the next migration a later build would add, which must back the file up to
// `<db>.bak-1` first and keep the rows. A file from a newer Mermaide is refused by both stores.
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { databaseBackupPath, DatabaseTooNewError, migrate, openDatabase, type Migration } from "@mermaide/storage";
import { afterEach, describe, expect, it } from "vitest";
import { dogfoodMigrations, DogfoodStore, openTelemetryStore, telemetryMigrations } from "../src/index.ts";

const dirs: string[] = [];
const tempDir = () => {
  const dir = mkdtempSync(join(tmpdir(), "mermaide-telemetry-migrations-"));
  dirs.push(dir);
  return dir;
};
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const backups = (dir: string) => readdirSync(dir).filter((name) => name.includes(".bak-"));
/** The next migration a later build might add, on top of the released ones. */
const next = (released: readonly Migration[], sql: string): Migration[] => [...released, { version: released.length + 1, name: "next", sql }];

describe("telemetry.db", () => {
  it("creates a new file at the latest version with no backup", () => {
    const dir = tempDir();
    const store = openTelemetryStore(join(dir, "telemetry.db"));
    store.close();
    expect(backups(dir)).toEqual([]);
  });

  it("backs the current telemetry schema up before the next migration, keeping its rows", () => {
    const dir = tempDir();
    const file = join(dir, "telemetry.db");
    openTelemetryStore(file).close();
    const writer = openDatabase(file);
    writer.prepare("INSERT INTO price_snapshot (id, model, prices_json, captured_ms) VALUES ('p1', 'anthropic/claude-sonnet-5', '{}', 1)").run();
    writer.close();

    const db = openDatabase(file);
    const report = migrate(db, next(telemetryMigrations, "ALTER TABLE price_snapshot ADD COLUMN source TEXT;"));
    expect(report).toEqual({ applied: [telemetryMigrations.length + 1], current: telemetryMigrations.length + 1, backup: databaseBackupPath(file, telemetryMigrations.at(-1)!.version) });
    expect(db.prepare("SELECT id, model, source FROM price_snapshot").all()).toEqual([{ id: "p1", model: "anthropic/claude-sonnet-5", source: null }]);
    db.close();
    const copy = openDatabase(databaseBackupPath(file, telemetryMigrations.at(-1)!.version));
    expect(copy.prepare("SELECT MAX(version) FROM schema_migrations").pluck().get()).toBe(telemetryMigrations.at(-1)!.version);
    expect(copy.prepare("SELECT id FROM price_snapshot").pluck().all()).toEqual(["p1"]);
    copy.close();
  });

  it("refuses a telemetry.db from a newer Mermaide, with no backup", () => {
    const dir = tempDir();
    const file = join(dir, "telemetry.db");
    const writer = openDatabase(file);
    migrate(writer, next(telemetryMigrations, "CREATE TABLE future (x TEXT) STRICT;"));
    writer.close();
    expect(() => openTelemetryStore(file)).toThrow(DatabaseTooNewError);
    expect(backups(dir)).toEqual([]);
  });
});

describe("dogfood.db", () => {
  const run = { id: "r1", sessionId: "s1", pid: 1, version: "0.1.0", workspaceHash: "w", startedMs: 1 };

  it("backs a version-1 file up to dogfood.db.bak-1 before the next migration, keeping its rows", () => {
    const dir = tempDir();
    const file = join(dir, "dogfood.db");
    const store = DogfoodStore.open(file);
    store.startRun(run);
    store.close();
    expect(backups(dir)).toEqual([]);

    const db = openDatabase(file);
    expect(migrate(db, next(dogfoodMigrations, "ALTER TABLE core_run ADD COLUMN host TEXT;")).backup).toBe(databaseBackupPath(file, 1));
    expect(db.prepare("SELECT id, outcome, host FROM core_run").all()).toEqual([{ id: "r1", outcome: "running", host: null }]);
    db.close();
    expect(existsSync(databaseBackupPath(file, 1))).toBe(true);
  });

  it("refuses a dogfood.db from a newer Mermaide, with no backup", () => {
    const dir = tempDir();
    const file = join(dir, "dogfood.db");
    const writer = openDatabase(file);
    migrate(writer, next(dogfoodMigrations, "CREATE TABLE future (x TEXT) STRICT;"));
    writer.close();
    expect(() => DogfoodStore.open(file)).toThrow(DatabaseTooNewError);
    expect(backups(dir)).toEqual([]);
  });
});
