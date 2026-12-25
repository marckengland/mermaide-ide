import {mkdtempSync,realpathSync,writeFileSync,readFileSync,symlinkSync,rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {afterEach,expect,it} from "vitest";
import {MemoryDraft} from "@mermaide/protocol";
import {MemoryStore} from "../../src/memory/store.ts";
import {verifyWindowsPrivatePath} from "../../../storage/src/windows-privacy.ts";
import {grantWindowsReadToEveryone,revokeWindowsReadFromEveryone} from "../../../storage/test/support/windows-acl.ts";
const roots:string[]=[],stores:MemoryStore[]=[];afterEach(()=>{for(const store of stores.splice(0))store.close();for(const root of roots.splice(0))rmSync(root,{recursive:true,force:true});});
function fixture(){const root=realpathSync(mkdtempSync(join(tmpdir(),"memory-store-")));roots.push(root);const configDir=join(root,"config"),dataDir=join(root,"data");
 const open=(repo="repo-a")=>{const store=new MemoryStore({configDir,dataDir,repo,clock:()=>Date.UTC(2026,10,6),hasSecrets:text=>text.includes("PRIVATE_CANARY")});stores.push(store);return store;};return {root,configDir,dataDir,open};}
const draft=()=>MemoryDraft.parse({scope:"repo",kind:"preference",content:"Use TypeScript for build scripts.",evidence:["User explicitly asked for TypeScript."],strength:0.9});
it("requires evidence, bounded strength and a known scope",()=>{expect(MemoryDraft.safeParse({...draft(),evidence:[]}).success).toBe(false);expect(MemoryDraft.safeParse({...draft(),strength:2}).success).toBe(false);expect(MemoryDraft.safeParse({...draft(),scope:"shared"}).success).toBe(false);});
it("persists a proposed entry without active Markdown, then approves exactly its revision and digest",()=>{
 const h=fixture(),store=h.open();expect(store.list().settings.enabled).toBe(false);const proposed=store.propose(draft());expect(proposed.status).toBe("proposed");expect(store.recall("TypeScript").entries).toEqual([]);
 expect(()=>store.review(proposed.id,{revision:proposed.revision,digest:"0".repeat(64),decision:"approve",allowGlobal:false})).toThrow();
 const approved=store.review(proposed.id,{revision:proposed.revision,digest:proposed.digest,decision:"approve",allowGlobal:false});expect(approved.status).toBe("approved");expect(readFileSync(approved.file!,"utf8")).toContain("Use TypeScript");store.configure({enabled:true,byteBudget:8192,topK:20});expect(store.recall("TypeScript build").entries.map(entry=>entry.id)).toEqual([approved.id]);
 expect(h.open().recall("TypeScript").entries.map(entry=>entry.id)).toEqual([approved.id]);
 if(process.platform==="win32"){
  expect(()=>verifyWindowsPrivatePath(approved.file!,false)).not.toThrow();
  grantWindowsReadToEveryone(approved.file!);
  try{expect(store.get(approved.id)).toMatchObject({status:"invalid",draft:null});expect(store.recall("TypeScript").entries).toEqual([]);}
  finally{revokeWindowsReadFromEveryone(approved.file!);}
  expect(store.recall("TypeScript").entries.map(entry=>entry.id)).toEqual([approved.id]);
 }
});
it("rejects secrets before proposal persistence or external source display",()=>{const h=fixture(),store=h.open();expect(()=>store.propose({...draft(),content:"PRIVATE_CANARY"})).toThrow(/secret/i);expect(store.list().entries).toEqual([]);const item=store.propose(draft()),approved=store.review(item.id,{revision:item.revision,digest:item.digest,decision:"approve",allowGlobal:false});writeFileSync(approved.file!,readFileSync(approved.file!,"utf8").replace("Use TypeScript","PRIVATE_CANARY"));expect(JSON.stringify(store.list())).not.toContain("PRIVATE_CANARY");store.configure({enabled:true,byteBudget:8192,topK:20});expect(store.recall("TypeScript").entries).toEqual([]);});
it("requires reapproval for external edits and excludes rejected and deleted entries",()=>{
 const h=fixture(),store=h.open();let item=store.propose(draft());item=store.review(item.id,{revision:item.revision,digest:item.digest,decision:"approve",allowGlobal:false});store.configure({enabled:true,byteBudget:8192,topK:20});writeFileSync(item.file!,readFileSync(item.file!,"utf8").replace("TypeScript","Rust"));const changed=store.get(item.id)!;expect(changed.status).toBe("changed");expect(store.recall("Rust").entries).toEqual([]);item=store.review(item.id,{revision:changed.revision,digest:changed.digest,decision:"approve",allowGlobal:false});expect(store.recall("Rust").entries).toHaveLength(1);
 item=store.edit(item.id,{revision:item.revision,digest:item.digest,draft:{...draft(),content:"Use Rust."}});expect(item.status).toBe("proposed");item=store.review(item.id,{revision:item.revision,digest:item.digest,decision:"reject",allowGlobal:false});expect(store.recall("Rust").entries).toEqual([]);store.remove(item.id,{revision:item.revision,digest:item.digest});expect(store.get(item.id)).toBeUndefined();expect(store.recall("Rust").entries).toEqual([]);
});
it("isolates repo entries and requires explicit global approval",()=>{
 const h=fixture(),a=h.open(),b=h.open("repo-b");a.configure({enabled:true,byteBudget:8192,topK:20});b.configure({enabled:true,byteBudget:8192,topK:20});let repo=a.propose(draft());a.review(repo.id,{revision:repo.revision,digest:repo.digest,decision:"approve",allowGlobal:false});expect(b.list().entries).toEqual([]);expect(b.get(repo.id)).toBeUndefined();
 const global=a.propose({...draft(),scope:"global"});expect(()=>a.review(global.id,{revision:global.revision,digest:global.digest,decision:"approve",allowGlobal:false})).toThrow(/global/i);a.review(global.id,{revision:global.revision,digest:global.digest,decision:"approve",allowGlobal:true});expect(b.recall("TypeScript").entries.map(item=>item.id)).toEqual([global.id]);
});
it("enforces a UTF-8 byte budget and refuses substituted source links",()=>{
 const h=fixture(),store=h.open();const proposal=store.propose({...draft(),content:"TypeScript "+"界".repeat(3000)}),item=store.review(proposal.id,{revision:proposal.revision,digest:proposal.digest,decision:"approve",allowGlobal:false});store.configure({enabled:true,byteBudget:256,topK:20});expect(store.recall("TypeScript").bytes).toBeLessThanOrEqual(256);expect(store.recall("TypeScript").entries).toEqual([]);
 rmSync(item.file!);const other=join(h.root,"other.md");writeFileSync(other,"private target");symlinkSync(other,item.file!);expect(store.get(item.id)?.status).toBe("invalid");expect(store.recall("TypeScript").entries).toEqual([]);
});
it("can explicitly approve the same published bytes after a lost approval commit",async()=>{
 const h=fixture(),store=h.open(),item=store.propose(draft());const {serializeMemory}=await import("../../src/memory/files.ts");writeFileSync(join(h.configDir,"memory",item.id+".md"),serializeMemory(item.id,"repo-a",draft(),item.updated),{mode:0o600});
 const approved=store.review(item.id,{revision:item.revision,digest:item.digest,decision:"approve",allowGlobal:false});expect(approved.status).toBe("approved");store.configure({enabled:true,byteBudget:8192,topK:20});expect(store.recall("TypeScript").entries.map(entry=>entry.id)).toEqual([item.id]);
});
it("keeps pending global proposals private until the explicit global approval",()=>{const h=fixture(),a=h.open(),b=h.open("repo-b"),item=a.propose({...draft(),scope:"global"});expect(b.list().entries).toEqual([]);expect(b.get(item.id)).toBeUndefined();a.review(item.id,{revision:item.revision,digest:item.digest,decision:"approve",allowGlobal:true});expect(b.get(item.id)?.status).toBe("approved");});
it("rechecks secret detection for already persisted pending proposals",()=>{const h=fixture();let known=false;const store=new MemoryStore({configDir:h.configDir,dataDir:h.dataDir,repo:"repo-a",hasSecrets:text=>known&&text.includes("late-known-credential")});stores.push(store);const item=store.propose({...draft(),content:"late-known-credential"});known=true;expect(store.get(item.id)).toMatchObject({status:"invalid",draft:null});expect(JSON.stringify(store.list())).not.toContain("late-known-credential");});
it("withholds unapproved edits of a globally approved source from a different repository",()=>{const h=fixture(),a=h.open(),b=h.open("repo-b");let item=a.propose({...draft(),scope:"global"});item=a.review(item.id,{revision:item.revision,digest:item.digest,decision:"approve",allowGlobal:true});writeFileSync(item.file!,readFileSync(item.file!,"utf8").replace("Use TypeScript","PRIVATE_NEW_REPO_TEXT"));expect(b.get(item.id)).toMatchObject({status:"changed",draft:null});expect(JSON.stringify(b.list())).not.toContain("PRIVATE_NEW_REPO_TEXT");});
it("rejects a draft whose encoded source exceeds the file bound before persistence",()=>{const h=fixture(),store=h.open();expect(()=>store.propose({...draft(),content:"x".repeat(8000),evidence:Array.from({length:20},()=>"界".repeat(1000))})).toThrow(/bound/i);expect(store.list().entries).toEqual([]);});
it("rejects known secrets in decoded fields even when JSON encoding escapes their bytes",()=>{const h=fixture(),secret='known"secret\\line\nvalue',store=new MemoryStore({configDir:h.configDir,dataDir:h.dataDir,repo:"repo-a",hasSecrets:text=>text.includes(secret)});stores.push(store);expect(()=>store.propose({...draft(),content:secret})).toThrow(/secret/i);expect(()=>store.propose({...draft(),evidence:[secret]})).toThrow(/secret/i);expect(store.list().entries).toEqual([]);});
