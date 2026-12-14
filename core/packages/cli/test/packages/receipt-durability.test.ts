import { afterEach, expect, it, vi } from "vitest";
const trace=vi.hoisted(()=>({synced:[] as string[]}));
vi.mock("node:fs",async importOriginal=>{const actual=await importOriginal<typeof import("node:fs")>();return{...actual,fsyncSync:(fd:number)=>{const stat=actual.fstatSync(fd,{bigint:true});trace.synced.push(String(stat.dev)+":"+String(stat.ino));return actual.fsyncSync(fd);}};});
import{mkdtempSync,rmSync,statSync,realpathSync}from"node:fs";import{join}from"node:path";import{tmpdir}from"node:os";import{PublishReceipts}from"../../src/packages/receipts.ts";
const roots:string[]=[];afterEach(()=>{roots.splice(0).forEach(root=>rmSync(root,{recursive:true,force:true}));trace.synced=[];});
it("syncs every newly created receipt-directory parent before admitting a remote write",()=>{const root=realpathSync(mkdtempSync(join(tmpdir(),"mpkg-sync-")));roots.push(root);const data=join(root,"new","data"),store=new PublishReceipts(data);store.claim("acme/registry","a".repeat(64));for(const path of[root,join(root,"new"),data,join(data,"packages"),store.directory]){const stat=statSync(path,{bigint:true});expect(trace.synced,path).toContain(String(stat.dev)+":"+String(stat.ino));}});
