import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { expect, it } from "vitest";
import { coreMigrations, migrate, openDatabase } from "../src/index.ts";
it("backs up the previous schema and restores its rows without silently downgrading new data", () => {
  const dir = mkdtempSync(join(tmpdir(), "artifact-upgrade-")), file = join(dir, "core.db"); let db = openDatabase(file);
  try {
    const previous = coreMigrations.filter(item => item.version < 14); migrate(db, previous);
    db.exec("INSERT INTO sessions(id,title,type,mode,status,created_at,updated_at) VALUES('original','Retained','vibe','autopilot','idle','2026-11-05','2026-11-05')");
    const before = db.prepare("SELECT * FROM sessions").all(), report = migrate(db, coreMigrations.filter(item => item.version <= 14));
    expect(report.applied).toEqual([14]); expect(report.backup).toBe(file + ".bak-13");
    expect(db.prepare("SELECT * FROM sessions").all()).toEqual(before);
    expect(db.prepare("SELECT COUNT(*) AS n FROM artifacts").get()).toEqual({ n: 0 });
    expect(() => migrate(db, previous)).toThrow();
    db.close(); copyFileSync(report.backup!, join(dir, "restore.db")); db = openDatabase(join(dir, "restore.db"));
    expect(migrate(db, previous).applied).toEqual([]); expect(db.prepare("SELECT * FROM sessions").all()).toEqual(before);
    expect(db.prepare("SELECT name FROM sqlite_master WHERE name='artifacts'").get()).toBeUndefined();
  } finally { if (db.open) db.close(); rmSync(dir, { recursive: true, force: true }); }
});
