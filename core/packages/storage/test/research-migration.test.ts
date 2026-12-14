import { mkdtempSync, rmSync, copyFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { coreMigrations, migrate, openDatabase } from "../src/index.ts";

it("backs up schema 16 before research storage and restores it for the prior migrator", () => {
  const root = mkdtempSync(join(tmpdir(), "mermaide-research-migration-")), file = join(root, "core.db"), prior = coreMigrations.filter(m => m.version <= 16), db = openDatabase(file);
  try {
    migrate(db, prior);
    db.prepare("INSERT INTO sessions(id,title,type,mode,status,created_at,updated_at) VALUES('retained','Retained','vibe','autopilot','idle','2026-11-06','2026-11-06')").run();
    const report = migrate(db, coreMigrations.filter(m => m.version <= 17)); expect(report.applied).toEqual([17]); expect(report.backup).toBe(file + ".bak-16");
    expect(db.prepare("SELECT COUNT(*) AS n FROM research_sources").get()).toEqual({ n: 0 });
    expect(db.prepare("SELECT title FROM sessions WHERE id='retained'").get()).toEqual({ title: "Retained" });
    expect(() => migrate(db, prior)).toThrow();
    const restoredFile = join(root, "restored.db"); copyFileSync(report.backup!, restoredFile);
    const restored = openDatabase(restoredFile);
    try {
      expect(migrate(restored, prior).applied).toEqual([]); expect(migrate(restored, prior).applied).toEqual([]);
      expect(restored.prepare("SELECT title FROM sessions WHERE id='retained'").get()).toEqual({ title: "Retained" });
      expect(restored.prepare("SELECT name FROM sqlite_master WHERE name='research_sources'").get()).toBeUndefined();
    } finally { restored.close(); }
  } finally { db.close(); rmSync(root, { recursive: true, force: true }); }
});
