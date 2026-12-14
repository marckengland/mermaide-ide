import { join } from "node:path";
import { existsSync } from "node:fs";
import { openDatabase, migrate, coreMigrations, type ArchiveManifest, type DataRoots } from "@mermaide/storage";
import { telemetryMigrations, dogfoodMigrations } from "@mermaide/telemetry";

export function migrateImportedDatabase(path: string, metadata: ArchiveManifest["databases"][number]): void {
  const db = openDatabase(path);
  try {
    migrate(db, metadata.path === "telemetry.db" ? telemetryMigrations : metadata.path === "dogfood.db" ? dogfoodMigrations : coreMigrations);
    if (metadata.path === "telemetry.db") {
      // A restored process cannot still own a dispatch. Keep its money held and uncertainty visible.
      db.prepare("UPDATE budget_call SET state='unknown',owner_id=NULL,owner_pid=NULL WHERE state IN ('reserved','dispatched')").run();
    }
    db.pragma("wal_checkpoint(TRUNCATE)");
  } finally { db.close(); }
}

export function rewriteImportedWorkspaces(roots: DataRoots, mappings: Readonly<Record<string, string>>): void {
  const path = join(roots.dataDir, "telemetry.db"); if (!existsSync(path)) return;
  const db = openDatabase(path), tables = ["llm_call", "budget_limit", "budget_session", "budget_call", "decision_setting", "decision", "decision_temperature", "decision_application_rejection"];
  try {
    db.transaction(() => {
      const present = new Set<string>();
      for (const table of tables) for (const row of db.prepare(`SELECT DISTINCT workspace_hash FROM ${table} WHERE workspace_hash IS NOT NULL`).all() as { workspace_hash: string }[]) present.add(row.workspace_hash);
      for (const [source, destination] of Object.entries(mappings)) if (source !== destination && present.has(destination)) throw new Error("Workspace mapping collides with another archived workspace");
      for (const [source, destination] of Object.entries(mappings)) {
        db.prepare("UPDATE decision SET record_json=json_set(record_json,'$.workspaceHash',?) WHERE workspace_hash=?").run(destination, source);
        for (const table of tables) db.prepare(`UPDATE ${table} SET workspace_hash=? WHERE workspace_hash=?`).run(destination, source);
      }
    }).immediate();
    db.pragma("wal_checkpoint(TRUNCATE)");
  } finally { db.close(); }
}
