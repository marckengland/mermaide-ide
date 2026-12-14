import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { expect, it } from "vitest";
import { SessionId } from "@mermaide/protocol";
import { createArtifactStore, migrate, openDatabase } from "../src/index.ts";
import { exportData, verifyArchive } from "../src/lifecycle/archive.ts";

it("includes committed artifact WAL rows in the portable session backup", async () => {
  const root = mkdtempSync(join(tmpdir(), "artifact-backup-")), configDir = join(root, "config"), dataDir = join(configDir, "data"), relative = join("workspaces", "a".repeat(32), "core.db");
  const db = openDatabase(join(dataDir, relative));
  try {
    migrate(db); const id = SessionId.parse("ses_" + "a".repeat(26));
    db.prepare("INSERT INTO sessions(id,title,type,mode,status,created_at,updated_at) VALUES(?,'Backup','vibe','autopilot','idle','2026-11-05','2026-11-05')").run(id);
    const store = createArtifactStore(db, { redact: text => text }), artifact = store.save(id, { kind: "code", title: "Retained code", content: "export const retained = true;", language: "ts", operationKey: "backup" });
    const archive = join(root, "saved.mermaide-backup"), stage = join(root, "stage");
    await exportData({ configDir, dataDir }, archive);
    const manifest = await verifyArchive(archive, { stageDir: stage });
    expect(manifest.databases).toContainEqual({ root: "data", path: relative.split("\\").join("/"), version: 19 });
    const restored = openDatabase(join(stage, "data", relative));
    try { expect(createArtifactStore(restored, { redact: text => text }).get(id, artifact.id)).toEqual(store.get(id, artifact.id)); } finally { restored.close(); }
  } finally { db.close(); rmSync(root, { recursive: true, force: true }); }
});
