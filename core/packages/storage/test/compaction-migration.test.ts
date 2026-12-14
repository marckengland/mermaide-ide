import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { coreMigrations, migrate, openDatabase } from "../src/index.ts";

it("backs up the additive compaction migration and preserves original messages on restore", () => {
  const directory = mkdtempSync(join(tmpdir(), "compaction-upgrade-"));
  const file = join(directory, "core.db");
  let db = openDatabase(file);
  try {
    const earlier = coreMigrations.slice(0, 9);
    migrate(db, earlier);
    db.exec("INSERT INTO sessions (id,title,type,mode,status,created_at,updated_at) VALUES ('s1','Original','vibe','autopilot','idle','2026-11-02','2026-11-02'); INSERT INTO turns (id,session_id,ordinal,state,prompt,request_fingerprint,created_at,updated_at) VALUES ('t1','s1',1,'completed','Original','fp','2026-11-02','2026-11-02'); INSERT INTO messages (session_id,ordinal,turn_id,role,content,created_at) VALUES ('s1',1,'t1','user','[]','2026-11-02');");
    const original = db.prepare("SELECT * FROM messages").all();
    const report = migrate(db);
    expect(report.applied).toContain(10);
    expect(report.backup).toBe(`${file}.bak-9`);
    expect(db.prepare("SELECT * FROM messages").all()).toEqual(original);
    expect(db.prepare("SELECT COUNT(*) AS n FROM compaction_heads").get()).toEqual({ n: 0 });
    expect(migrate(db).applied).toEqual([]);
    db.close();
    const restored = join(directory, "restored.db");
    copyFileSync(report.backup!, restored);
    db = openDatabase(restored);
    expect(migrate(db, earlier).applied).toEqual([]);
    expect(db.prepare("SELECT * FROM messages").all()).toEqual(original);
    expect(db.prepare("SELECT name FROM sqlite_master WHERE name = 'compaction_heads'").get()).toBeUndefined();
  } finally { if (db.open) db.close(); rmSync(directory, { recursive: true, force: true }); }
});
