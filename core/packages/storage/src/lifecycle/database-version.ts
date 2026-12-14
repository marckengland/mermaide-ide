import type Database from "better-sqlite3";

/** Mermaide's versioned migrator uses this table, rather than SQLite's application user_version. */
export function archiveDatabaseVersion(db: Database.Database): number {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='schema_migrations'").get()) return 0;
  const row = db.prepare("SELECT COALESCE(MAX(version),0) AS version FROM schema_migrations").get() as { version?: unknown };
  if (typeof row.version !== "number" || !Number.isSafeInteger(row.version) || row.version < 0) throw new Error("Invalid database migration version");
  return row.version;
}
