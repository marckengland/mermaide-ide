import { afterEach, expect, it } from "vitest";
import { mkdtempSync, realpathSync, rmSync, readFileSync, appendFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MonitorDefinition } from "@mermaide/protocol";
import { ActionAuditLog, createJobStore, createMonitorStore, migrate, openDatabase } from "@mermaide/storage";
import { ActionAuditRuntime, auditSubject } from "../../src/audit/runtime.ts";
import { MonitorService } from "../../src/monitors/service.ts";
const cleanups:(()=>void|Promise<void>)[]=[];afterEach(async()=>{for(const close of cleanups.splice(0))await close();});
function fixture(){const root=realpathSync(mkdtempSync(join(tmpdir(),"audit-jobs-"))),log=new ActionAuditLog({directory:join(root,"audit")}),audit=new ActionAuditRuntime(log,"a".repeat(32)),db=openDatabase(join(root,"core.db"));migrate(db);const jobs=createJobStore(db,(action,id,status)=>audit.require({kind:"job.intent",phase:"intent",action,subject:auditSubject(id),status:status??null}));cleanups.push(()=>{db.close();rmSync(root,{recursive:true,force:true});});return{root,log,audit,db,jobs};}
it("records job intents before commit, preserves rollback truth, and allows cancellation after audit failure",()=>{
 const h=fixture(),id="private-job-canary";h.jobs.create({id,kind:"scheduled",scope:"private-scope",payload:{secret:"private-payload"},now:0});const lease=h.jobs.claim(id,"owner",1)!;h.jobs.finish(id,lease,"completed",2);
 expect(h.log.page("a".repeat(32)).entries.map(e=>[e.action,e.phase,e.status])).toEqual([["finish","intent","completed"],["claim","intent","running"],["create","intent","queued"]]);
 expect(()=>h.jobs.transaction(()=>{h.jobs.create({id:"rolled-back",kind:"scheduled",scope:"scope",payload:{},now:3});throw Error("rollback");})).toThrow("rollback");expect(h.jobs.get("rolled-back")).toBeUndefined();expect(h.log.page("a".repeat(32)).entries[0]).toMatchObject({phase:"intent",action:"create"});
 h.jobs.create({id:"cancel-me",kind:"scheduled",scope:"scope",payload:{},now:4});appendFileSync(h.log.path,"broken");expect(()=>h.jobs.create({id:"blocked",kind:"turn",scope:"scope",payload:{},now:5})).toThrow();expect(h.jobs.get("blocked")).toBeUndefined();expect(()=>h.jobs.cancel("cancel-me",6)).not.toThrow();expect(h.jobs.get("cancel-me")?.status).toBe("cancelled");
 const bytes=readFileSync(h.log.path,"utf8");for(const secret of [id,"private-scope","private-payload"])expect(bytes).not.toContain(secret);
});
it("records monitor checks and triggers before actions, and blocks commands if trigger audit fails",async()=>{
 const h=fixture(),store=createMonitorStore(h.db,h.jobs);let now=0,checks=0,commands=0,denyTrigger=false;const sessionId="ses_00000000000000000000000000";
 const record=store.create(MonitorDefinition.parse({name:"private-monitor",schedule:{everySeconds:60},check:{kind:"command",command:"secret-check"},condition:{kind:"exit",code:1},onTrigger:{kind:"run-command",command:"secret-command"}}),sessionId,now);
 const service=new MonitorService({store,jobs:h.jobs,clock:()=>now,ports:{audit:(kind,context)=>{if(denyTrigger&&kind==="monitor.trigger")throw Error("audit unavailable");h.audit.require({kind,phase:"intent",subject:auditSubject(context.jobId)});},check:async()=>{checks++;return{exitCode:1};},command:async()=>{commands++;},startAgent:()=>{throw Error("no agent");},agentState:()=>"missing",abortAgent:()=>{},notify:()=>{}}});cleanups.unshift(()=>service.close());
 now=60_001;await service.tick();expect({checks,commands}).toEqual({checks:1,commands:1});expect(h.log.page("a".repeat(32)).entries.filter(e=>e.kind.startsWith("monitor.")).map(e=>e.kind)).toEqual(["monitor.trigger","monitor.check"]);const job=h.jobs.list().find(job=>job.kind==="monitor")!;expect(h.log.page("a".repeat(32)).entries.filter(e=>e.kind==="job.intent"&&e.subject===auditSubject(job.id)).map(e=>e.action)).toEqual(["finish","claim","create"]);
 // Re-arm the literal condition through a second monitor, then deny its trigger receipt.
 store.create(record.definition,sessionId,now);denyTrigger=true;now+=60_001;await service.tick();expect(commands).toBe(1);expect(readFileSync(h.log.path,"utf8")).not.toContain("secret-command");
});
