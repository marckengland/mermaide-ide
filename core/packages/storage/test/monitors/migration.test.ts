import {copyFileSync,mkdtempSync,rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {expect,it} from "vitest";
import {coreMigrations,createJobStore,createMonitorStore,migrate,openDatabase} from "../../src/index.ts";
import {MonitorDefinition} from "@mermaide/protocol";
it("backs up schema 18, preserves jobs and monitor admission on reopen, and refuses an unsafe downgrade",()=>{
 const root=mkdtempSync(join(tmpdir(),"monitor-upgrade-")),file=join(root,"core.db"),prior=coreMigrations.filter(item=>item.version<=18);let db=openDatabase(file);let id="";
 try{
  migrate(db,prior);createJobStore(db).create({id:"retained_job",kind:"scheduled",scope:"retained",payload:{retained:true},now:0});
  const report=migrate(db);expect(report.applied).toEqual([19]);expect(report.backup).toBe(file+".bak-18");
  const item=createMonitorStore(db).create(MonitorDefinition.parse({name:"Retained",schedule:{everySeconds:60},check:{kind:"file",path:"build.log"},condition:{kind:"contains",text:"failed"},onTrigger:{kind:"notify"}}),"ses_00000000000000000000000000",0);id=item.id;
  expect(()=>migrate(db,prior)).toThrow();expect(createJobStore(db).get("retained_job")?.payload).toEqual({retained:true});
  const restored=join(root,"restored.db");copyFileSync(report.backup!,restored);const backup=openDatabase(restored);
  try{expect(migrate(backup,prior).applied).toEqual([]);expect(createJobStore(backup).get("retained_job")?.payload).toEqual({retained:true});expect(backup.prepare("SELECT name FROM sqlite_master WHERE name='monitors'").get()).toBeUndefined();}finally{backup.close();}
  db.close();db=openDatabase(file);expect(migrate(db).applied).toEqual([]);expect(createMonitorStore(db).get(id)).toMatchObject({enabled:true,nextDue:60_000});
 }finally{db.close();rmSync(root,{recursive:true,force:true});}
});
