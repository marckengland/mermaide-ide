import { afterEach, expect, it } from "vitest";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { exportData, inspectArchive } from "../src/lifecycle/archive.ts";
import { importData } from "../src/lifecycle/restore.ts";
import { acquireDataMaintenanceGate } from "../src/lifecycle/maintenance.ts";
import { Snapshot } from "../../snapshot/src/snapshot.ts";

const directories: string[] = [], hash = "a".repeat(32);
afterEach(() => { for (const path of directories.splice(0)) rmSync(path, { recursive: true, force: true }); });
function fixture() {
  const root=realpathSync(mkdtempSync(join(tmpdir(),"mermaide-review-")));directories.push(root);
  const roots=(name:string)=>{const configDir=join(root,name),dataDir=join(configDir,"data");mkdirSync(dataDir,{recursive:true});return{configDir,dataDir};};
  const source=roots("source"),target=roots("target"),archive=join(root,"saved.mermaide-backup"),workspace=join(root,"workspace");mkdirSync(workspace);
  const put=(path:string,value:string)=>{mkdirSync(dirname(path),{recursive:true});writeFileSync(path,value);};
  return{root,source,target,archive,workspace,put};
}
it("round trips an ordinary shadow repository and can create another real checkpoint",async()=>{
  const f=fixture();f.put(join(f.workspace,"note.txt"),"before");const source=new Snapshot({worktree:f.workspace,gitdir:join(f.source.dataDir,"snapshot",hash)});const first=await source.track();
  const exported=await exportData(f.source,f.archive);await importData(f.target,f.archive,{approvalHash:exported.manifestSha256,overwrite:true});
  const restored=new Snapshot({worktree:f.workspace,gitdir:join(f.target.dataDir,"snapshot",hash)});expect(await restored.track()).toBe(first);
  f.put(join(f.workspace,"note.txt"),"after");expect(await restored.track()).not.toBe(first);
});
it.skipIf(process.platform==="win32")("omits executable Git controls and never runs an imported reference transaction hook",async()=>{
  const f=fixture();f.put(join(f.workspace,"note.txt"),"safe");const source=new Snapshot({worktree:f.workspace,gitdir:join(f.source.dataDir,"snapshot",hash)}),tree=await source.track(),marker=join(f.root,"executed");
  const hook=join(source.gitdir,"hooks","reference-transaction");f.put(hook,"#!/bin/sh\nprintf executed > '"+marker+"'\n");chmodSync(hook,0o700);
  const exported=await exportData(f.source,f.archive),manifest=await inspectArchive(f.archive);
  expect(manifest.files.some(file=>file.path.endsWith("/hooks/reference-transaction"))).toBe(false);
  expect(manifest.omissions.some(file=>file.path.endsWith("/hooks/reference-transaction"))).toBe(true);
  await importData(f.target,f.archive,{approvalHash:exported.manifestSha256,overwrite:true});
  const restored=new Snapshot({worktree:f.workspace,gitdir:join(f.target.dataDir,"snapshot",hash),retainedTrees:()=>[tree]});await restored.track();await restored.cleanup();expect(existsSync(marker)).toBe(false);
});
it.skipIf(process.platform!=="darwin")("does not restore case aliases of runtime tokens or replace the live maintenance gate",async()=>{
  const f=fixture();mkdirSync(join(f.source.dataDir,"Lifecycle"));f.put(join(f.source.dataDir,"Run","archived-token.json"),"synthetic runtime");
  const exported=await exportData(f.source,f.archive);let gate=0;
  await importData(f.target,f.archive,{approvalHash:exported.manifestSha256,overwrite:true,onProgress:event=>{
    if(event.phase==="verified")gate=lstatSync(join(f.target.dataDir,"lifecycle","maintenance.lock.db")).ino;
    if(event.phase==="installing"){expect(lstatSync(join(f.target.dataDir,"lifecycle","maintenance.lock.db")).ino).toBe(gate);expect(acquireDataMaintenanceGate(f.target.dataDir)).toBeNull();}
  }});
  expect(existsSync(join(f.target.dataDir,"run","archived-token.json"))).toBe(false);
  expect(lstatSync(join(f.target.dataDir,"lifecycle","maintenance.lock.db")).ino).toBe(gate);
});
it.each([false,true])("refuses a destination changed after preflight, including absence (overwrite=%s)",async overwrite=>{
  const f=fixture();f.put(join(f.source.configDir,"a-note"),"archive a");f.put(join(f.source.configDir,"b-note"),"archive b");
  const exported=await exportData(f.source,f.archive),manifest=await inspectArchive(f.archive),files=manifest.files.filter(file=>file.root==="config");
  expect(files).toHaveLength(2);const first=join(f.target.configDir,files[0]!.path),second=join(f.target.configDir,files[1]!.path);
  if(overwrite){f.put(first,"original a");f.put(second,"original b");}
  await expect(importData(f.target,f.archive,{approvalHash:exported.manifestSha256,overwrite,onProgress:event=>{if(event.phase==="installing"&&event.files===1)f.put(second,"newer unreviewed edit");}})).rejects.toThrow(/changed|review/i);
  expect(readFileSync(second,"utf8")).toBe("newer unreviewed edit");if(overwrite)expect(readFileSync(first,"utf8")).toBe("original a");else expect(existsSync(first)).toBe(false);
});
