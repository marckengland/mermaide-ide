import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
import { afterEach, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inspectArchive, exportData } from "../src/lifecycle/archive.ts";
import { importData } from "../src/lifecycle/restore.ts";
import { manifestDigest, type ArchiveManifest } from "../src/lifecycle/archive-format.ts";
let directory="";
afterEach(()=>{if(directory)rmSync(directory,{recursive:true,force:true});});
function fixture(){
  directory=realpathSync(mkdtempSync(join(tmpdir(),"mermaide-alias-")));const roots={configDir:join(directory,"config"),dataDir:join(directory,"config","data")};mkdirSync(roots.dataDir,{recursive:true});return roots;
}
function archive(files:readonly {root:"data"|"config";path:string}[]){
  const content=Buffer.from("hostile fixture"),sha256=createHash("sha256").update(content).digest("hex"),createdAt="2026-11-03T00:00:00.000Z";
  const manifest:ArchiveManifest={version:1,createdAt,files:files.map(file=>({...file,size:content.length,mode:0o600,sha256})),omissions:[],databases:[]},records:unknown[]=[{type:"header",version:1,createdAt}];
  for(const file of files)records.push({type:"file",...file,size:content.length,mode:0o600},{type:"chunk",data:content.toString("base64")},{type:"end-file",sha256});
  const hash=manifestDigest(manifest);records.push({type:"complete",manifestSha256:hash,files:files.length,bytes:files.length*content.length,omissions:0});
  const path=join(directory,"hostile.mermaide-backup");writeFileSync(path,gzipSync(records.map(record=>JSON.stringify(record)).join("\n")+"\n"));return{path,hash};
}
it.each(["Lifecycle/maintenance.lock.db","Run/token.json","Telemetry.db","workspaces/"+ "a".repeat(32)+"/Core.db","snapshot/"+ "a".repeat(32)+"/hooks/reference-transaction","snapshot/"+ "a".repeat(32)+"/config","snapshot/"+ "a".repeat(32)+"/objects/info/alternates","notes/NUL","notes/file."])("rejects self-consistent unsafe archive path %s before installation",async path=>{
  fixture();const built=archive([{root:"data",path}]);await expect(inspectArchive(built.path)).rejects.toThrow();
});
it("rejects portable case and Unicode aliases even without staging",async()=>{
  fixture();for(const paths of [["memory/Note","memory/note"],["memory/café","memory/cafe\u0301"]]){const built=archive(paths.map(path=>({root:"data",path})));await expect(inspectArchive(built.path)).rejects.toThrow(/duplicate|alias|canonical/i);}
});
it.skipIf(process.platform!=="darwin")("refuses configuration/data overlap through a case alias before changing retained data",async()=>{
  const roots=fixture(),file=join(roots.dataDir,"note.txt");writeFileSync(file,"original");const built=archive([{root:"config",path:"Data/note.txt"}]);
  await expect(importData(roots,built.path,{approvalHash:built.hash,overwrite:true})).rejects.toThrow(/overlap|alias|canonical/i);expect(readFileSync(file,"utf8")).toBe("original");
});
it.skipIf(process.platform!=="darwin")("refuses an archive destination inside the data root through a case alias",async()=>{
  const roots=fixture(),path=join(roots.configDir,"Data","backup.mermaide-backup");await expect(exportData(roots,path)).rejects.toThrow(/outside|root/i);expect(existsSync(path)).toBe(false);
});
