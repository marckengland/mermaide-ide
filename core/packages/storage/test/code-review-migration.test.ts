import { mkdtempSync,rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { expect,it } from "vitest";
import { coreMigrations,migrate,openDatabase } from "../src/index.ts";
it("backs up migration15 data before adding review storage and refuses an older binary",()=>{
 const directory=mkdtempSync(join(tmpdir(),"review-migration-")),file=join(directory,"core.db"),db=openDatabase(file),prior=coreMigrations.filter(m=>m.version<=15);
 try{migrate(db,prior);db.prepare("INSERT INTO sessions(id,title,type,mode,status,created_at,updated_at) VALUES('retained','Retained','vibe','autopilot','idle','2026-11-05','2026-11-05')").run();const report=migrate(db,coreMigrations.filter(m=>m.version<=16));expect(report.applied).toEqual([16]);expect(report.backup).toBe(file+".bak-15");expect(db.prepare("SELECT title FROM sessions WHERE id='retained'").get()).toEqual({title:"Retained"});expect(db.prepare("SELECT COUNT(*) AS n FROM code_review_run").get()).toEqual({n:0});expect(()=>migrate(db,prior)).toThrow();
 const backup=openDatabase(report.backup!);try{expect(backup.prepare("SELECT name FROM sqlite_master WHERE name='code_review_run'").get()).toBeUndefined();expect(backup.prepare("SELECT title FROM sessions WHERE id='retained'").get()).toEqual({title:"Retained"});}finally{backup.close();}
 }finally{db.close();rmSync(directory,{recursive:true,force:true});}
});
