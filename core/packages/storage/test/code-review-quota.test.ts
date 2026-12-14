import { expect,it } from "vitest";
import { CodeReviewRun } from "@mermaide/protocol";
import { createCodeReviewStore } from "../src/code-reviews.ts";
import { harness } from "../../engine/test/support/scripted.ts";
function row(sessionId:CodeReviewRun["sessionId"],index:number) {
 const hash=index.toString(16).padStart(32,"0");return CodeReviewRun.parse({id:"rev_"+hash,revision:0,sessionId,target:{kind:"session",sessionId},mode:"code",sourceHash:"a".repeat(64),configurationHash:"b".repeat(64),authors:[],unknownAuthors:true,reviewers:["p/one","p/two"],state:"queued",verdict:"pending",files:[{path:"a.ts",status:"modified",beforeHash:"c".repeat(64),afterHash:"d".repeat(64),beforeLines:1,afterLines:1}],groups:[{id:"e".repeat(64),paths:["a.ts"],changedLines:2,state:"pending",workers:[],problem:null}],skipped:[],findings:[],graph:"unavailable",summary:"Queued",problem:null,createdAt:"2026-11-05T00:00:00.000Z",updatedAt:"2026-11-05T00:00:00.000Z"});
}
const finding=(index:number)=>({id:index.toString(16).padStart(64,"0"),groupId:"e".repeat(64),path:"a.ts",side:"after" as const,line:1,severity:"P2" as const,category:"correctness" as const,message:"x".repeat(4000),reviewers:["p/one"],status:"confirmed" as const,verifier:null,verification:null,evidenceHashes:[]});
it("accounts for growing evidence on updates and keeps the whole review store within 64 MiB",async()=>{
 const h=harness({}),store=createCodeReviewStore(h.db),source={"a.ts":{before:"a".repeat(900*1024),after:"b".repeat(900*1024)}},runs=Array.from({length:32},(_,i)=>row(h.sessionId,i+1));
 try{for(const run of runs)store.put(run,source);let blocked=false;for(const run of runs){try{store.put({...run,revision:1,state:"running",findings:Array.from({length:100},(_,i)=>finding(i+1))});}catch{blocked=true;break;}}
 expect(blocked).toBe(true);const actual=h.db.prepare("SELECT SUM(length(CAST(data AS BLOB))+length(CAST(source AS BLOB))) AS bytes FROM code_review_run").get() as {bytes:number};expect(actual.bytes).toBeLessThanOrEqual(64*1024*1024);expect(store.source(runs[0]!.id,"a.ts","after")).toBe(source["a.ts"].after);
 }finally{await h.engine.close();h.db.close();}
});
it("reserves terminal-state space so metadata growth cannot prevent interrupted-run recovery",async()=>{
 const h=harness({}),store=createCodeReviewStore(h.db),run=row(h.sessionId,1);store.put(run,{"a.ts":{before:"before",after:"after"}});
 const sized=(target:number)=>{const value={...run,revision:1,state:"running" as const,findings:[] as ReturnType<typeof finding>[],summary:""};while(true){const next=[...value.findings,finding(value.findings.length+1)];if(Buffer.byteLength(JSON.stringify({...value,findings:next}))>target)break;value.findings=next;}value.summary="q".repeat(target-Buffer.byteLength(JSON.stringify(value)));return value;};
 try{expect(()=>store.put(sized(1024*1024-64))).toThrow(/metadata|limit/i);const admitted=sized(1024*1024-8192-256);store.put(admitted);expect(store.recover()).toBe(1);expect(store.get(run.id)).toMatchObject({state:"interrupted",verdict:"incomplete"});expect(store.get(run.id)?.findings).toHaveLength(admitted.findings.length);expect(store.source(run.id,"a.ts","after")).toBe("after");
 }finally{await h.engine.close();h.db.close();}
});
