import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { coreMigrations, createJobStore, migrate, openDatabase } from "../../src/index.ts";
it("backs up migration 17, retains admitted jobs on reopen, and refuses downgrade writes", () => {
  const dir=mkdtempSync(join(tmpdir(),"jobs-migration-")),file=join(dir,"core.db"),prior=coreMigrations.filter(m=>m.version<=17);
  const db=openDatabase(file);
  try {
    migrate(db,prior);
    db.prepare("INSERT INTO sessions(id,title,type,mode,status,created_at,updated_at) VALUES('retained','Retained','vibe','autopilot','idle','2026-11-06','2026-11-06')").run();
    const report=migrate(db,coreMigrations.filter(m=>m.version<=18));expect(report.applied).toEqual([18]);expect(report.backup).toBe(file+".bak-17");
    createJobStore(db).create({id:"job_retained",kind:"scheduled",scope:"fixture",payload:{admitted:"retained"},now:0});
    expect(()=>migrate(db,prior)).toThrow();
    expect(db.prepare("SELECT title FROM sessions WHERE id='retained'").get()).toEqual({title:"Retained"});
    const restoredFile=join(dir,"restored.db");copyFileSync(report.backup!,restoredFile);const restored=openDatabase(restoredFile);
    try {expect(migrate(restored,prior).applied).toEqual([]);expect(restored.prepare("SELECT name FROM sqlite_master WHERE name='jobs'").get()).toBeUndefined();} finally {restored.close();}
  } finally {db.close();}
  const reopened=openDatabase(file);
  try {migrate(reopened);expect(createJobStore(reopened).get("job_retained")?.payload).toEqual({admitted:"retained"});}
  finally {reopened.close();rmSync(dir,{recursive:true,force:true});}
});
