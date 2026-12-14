import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { expect, it } from "vitest";
import { SessionId, TurnId } from "@mermaide/protocol";
import { coreMigrations, createResearchStore, migrate, openDatabase } from "../src/index.ts";
import { exportData, verifyArchive } from "../src/lifecycle/archive.ts";

it("includes source WAL rows and their turn ownership in a portable backup", async () => {
  const root = mkdtempSync(join(tmpdir(), "research-backup-")), configDir = join(root, "config"), dataDir = join(configDir, "data"), relative = join("workspaces", "a".repeat(32), "core.db"), db = openDatabase(join(dataDir, relative));
  try {
    migrate(db); const sessionId = SessionId.parse("ses_00000000000000000000000001"), turnId = TurnId.parse("trn_00000000000000000000000001");
    db.prepare("INSERT INTO sessions(id,title,type,mode,status,created_at,updated_at) VALUES(?,'Backup','vibe','autopilot','idle','2026-11-06','2026-11-06')").run(sessionId);
    db.prepare("INSERT INTO turns(id,session_id,ordinal,state,prompt,request_fingerprint,created_at,updated_at) VALUES(?,?,1,'completed','Research','fp','2026-11-06','2026-11-06')").run(turnId, sessionId);
    const store = createResearchStore(db, { redact: text => text }); store.record({ sessionId, turnId }, { kind: "page", title: "Retained source", url: "https://example.test/guide" });
    const archive = join(root, "saved.mermaide-backup"), stage = join(root, "stage"); await exportData({ configDir, dataDir }, archive);
    const manifest = await verifyArchive(archive, { stageDir: stage });
    expect(manifest.databases).toContainEqual({ root: "data", path: relative.split("\\").join("/"), version: coreMigrations.at(-1)!.version });
    const restored = openDatabase(join(stage, "data", relative));
    try { expect(createResearchStore(restored, { redact: text => text }).list(sessionId)).toEqual(store.list(sessionId)); } finally { restored.close(); }
  } finally { db.close(); rmSync(root, { recursive: true, force: true }); }
});
