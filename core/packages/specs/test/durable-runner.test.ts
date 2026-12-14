import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Engine, estimateTokens } from "@mermaide/engine";
import { createJobStore, createSessionStore, createTurnStore, migrate, openDatabase } from "@mermaide/storage";
import { afterEach, expect, it, vi } from "vitest";
import { ScriptedModel, stop, text, untilAborted } from "../../engine/test/support/scripted.ts";
import { SpecEngine } from "../src/engine.ts";
import { TaskRunner } from "../src/runner.ts";
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
function fixture(pauseAfterFirst=false) {
  const workspace = realpathSync(mkdtempSync(join(tmpdir(),"durable-spec-")));
  const dir = join(workspace,".mermaide/specs/demo"); mkdirSync(dir,{recursive:true});
  writeFileSync(join(dir,"requirements.md"),"# Requirements\n");
  writeFileSync(join(dir,"design.md"),"# Design\n");
  writeFileSync(join(dir,"tasks.md"),"- [ ] 1. First task\n- [ ] 2. Second task\n");
  writeFileSync(join(dir,"spec.json"),JSON.stringify({version:1,workflow:"requirements-first",phase:"executing",approvals:{requirements:null,design:null,tasks:null}}));
  const db = openDatabase(":memory:"); migrate(db);
  const jobs = createJobStore(db), sessions = createSessionStore(db), turns = createTurnStore(db);
  let pre = 0, verified = 0;
  const instances: {host:Engine;runner:TaskRunner;specs:SpecEngine}[] = [];
  function make(model: ScriptedModel,maxAttempts=3,onFinished?:()=>void,recoverable=true) {
    const host = new Engine({ sessions, turns, jobs, model,jobRecovery:recoverable }), specs = new SpecEngine({workspace,host});
    const runner = new TaskRunner({workspace,host,specs,jobs,maxAttempts,recoverable,estimate:estimateTokens,readAccess:()=>({allowed:true}),
      onEvent:event=>{if(event.reason==="finished")onFinished?.();},
      roleChain:()=>["fixture/pinned"],
      hooks:{taskStarting:async()=>{pre++;return {decision:"run"};},taskFinished:async()=>({fired:[],suppressed:[]})},
      verifier:{verify:async()=>{verified++;if(pauseAfterFirst&&verified===1)jobs.pause(true);return {outcome:"passed",checks:[]};}},
    });
    instances.push({host,runner,specs}); return {host,runner,specs};
  }
  cleanups.push(async()=>{for(const item of instances){item.runner.close();await item.runner.idle();item.specs.close();await item.host.close();}db.close();rmSync(workspace,{recursive:true,force:true});});
  return {db,dir,jobs,turns,sessions,make,counts:()=>({pre,verified})};
}
it("recovers the same pinned session and turn, verifies anew, and finishes the remaining queue", async () => {
  const h=fixture(); let ready!:()=>void; const started=new Promise<void>(resolve=>{ready=resolve;});
  const first=h.make(new ScriptedModel([async function*(_request,signal){ready();await untilAborted(signal);}]));
  const run=first.runner.startAll({id:"demo"}); if(!run.ok)throw Error(run.error.message);
  await started;
  const job=h.jobs.recoverable("spec")[0]!, checkpoint=job.checkpoint as {current:{sessionId:string;turns:string[]}};
  const original=checkpoint.current.turns[0]!;
  first.runner.close();await first.runner.idle();await first.host.close();
  expect(h.jobs.get(job.id)?.status).toBe("running");
  expect(h.turns.getTurn(original as never)?.state).toBe("calling_model");
  const secondModel=new ScriptedModel([[text("first done"),stop],[text("second done"),stop]]);
  const second=h.make(secondModel);second.runner.recover();second.host.turns.recover();await second.runner.idle();
  expect(h.jobs.get(job.id)?.status).toBe("completed");
  expect(secondModel.requests[0]).toMatchObject({turnId:original,sessionId:checkpoint.current.sessionId,model:"fixture/pinned"});
  expect(h.turns.listTurns(checkpoint.current.sessionId as never)).toHaveLength(1);
  expect(h.counts()).toEqual({pre:2,verified:2});
  expect(readFileSync(join(h.dir,"tasks.md"),"utf8")).toContain("[x] 2.");
});
it("blocks changed admitted spec sources before any recovered model call", async () => {
  const h=fixture();let ready!:()=>void;const started=new Promise<void>(resolve=>{ready=resolve;});
  const first=h.make(new ScriptedModel([async function*(_request,signal){ready();await untilAborted(signal);}]));
  first.runner.startTask({id:"demo",task:"1"});await started;first.runner.close();await first.runner.idle();await first.host.close();
  const old=h.jobs.recoverable("spec")[0]!;h.jobs.claim(old.id,"dead-worker",Date.now(),60000);
  writeFileSync(join(h.dir,"design.md"),"# Different admitted source\n");
  const model=new ScriptedModel([]), second=h.make(model);second.runner.recover();second.host.turns.recover();await second.runner.idle();await second.host.turns.whenIdle();
  expect(h.jobs.list().find(job=>job.kind==="spec")?.status).toBe("blocked");
  expect(model.requests).toHaveLength(0);
});

it("drains an active spec to its verified checkpoint and resumes the remaining task after unpause",async()=>{
 const h=fixture(true),model=new ScriptedModel([[text("first"),stop],[text("second"),stop]]),instance=h.make(model);
 const run=instance.runner.startAll({id:"demo"});if(!run.ok)throw Error(run.error.message);
 await vi.waitFor(()=>expect(h.counts().verified).toBe(1));
 await vi.waitFor(()=>expect(h.jobs.control()).toEqual({paused:true,ready:true}));
 expect(model.requests).toHaveLength(1);expect(readFileSync(join(h.dir,"tasks.md"),"utf8")).toContain("[x] 1.");
 h.jobs.pause(false);await run.value.done;
 expect(h.jobs.list().find(job=>job.kind==="spec")?.status).toBe("completed");expect(model.requests).toHaveLength(2);
});

it("retains the originally resolved attempt cap when defaults change across restart",async()=>{
 const h=fixture();let ready!:()=>void;const started=new Promise<void>(resolve=>{ready=resolve;});
 const first=h.make(new ScriptedModel([async function*(_request,signal){ready();await untilAborted(signal);}]),1);
 first.runner.startTask({id:"demo",task:"1"});await started;first.runner.close();await first.runner.idle();await first.host.close();
 const job=h.jobs.recoverable("spec")[0]!;expect(job.payload).toMatchObject({request:{maxAttempts:1}});
 const model=new ScriptedModel([async function*(){throw Error("fixture failure");},[text("unexpected retry"),stop]]),second=h.make(model,3);
 second.runner.recover();second.host.turns.recover();await vi.waitFor(()=>expect(h.jobs.get(job.id)?.status).toBe("blocked"));expect(model.requests).toHaveLength(1);
 const receipts=second.runner.receipts({id:"demo"});expect(receipts).toMatchObject({ok:true,value:[{maxAttempts:1,attempts:1,outcome:"failed"}]});
});

it("reconciles a saved receipt at the final checkpoint gap, verifies anew, and continues without replaying the turn or hooks",async()=>{
 const h=fixture();let captured:unknown,id="";let first:ReturnType<typeof h.make>;
 first=h.make(new ScriptedModel([[text("first"),stop]]),3,()=>{
  const job=h.jobs.recoverable("spec")[0]!;id=job.id;captured=structuredClone(job.checkpoint);first.runner.close();
 });
 const run=first.runner.startAll({id:"demo"});if(!run.ok)throw Error(run.error.message);await run.value.done;await first.host.close();
 expect(captured).toMatchObject({current:{phase:"post"}});
 // Restore the exact database checkpoint captured before its next write; the committed receipt stays on disk.
 h.db.prepare("UPDATE jobs SET checkpoint=?,status='running',lease_owner=NULL,lease_until=NULL WHERE id=?").run(JSON.stringify(captured),id);
 const model=new ScriptedModel([[text("second"),stop]]),second=h.make(model);second.runner.recover();second.host.turns.recover();await second.runner.idle();
 expect(h.jobs.get(id)?.status).toBe("completed");expect(model.requests).toHaveLength(1);expect(h.counts()).toEqual({pre:2,verified:3});
 expect(readFileSync(join(h.dir,"tasks.md"),"utf8")).toContain("[x] 2.");
});

it("blocks invocation-owned spec recovery rather than replacing its temporary policy and budget",async()=>{
 const h=fixture();let ready!:()=>void;const started=new Promise<void>(resolve=>{ready=resolve;});
 const first=h.make(new ScriptedModel([async function*(_request,signal){ready();await untilAborted(signal);}]),1,undefined,false);
 first.runner.startTask({id:"demo",task:"1"});await started;first.runner.close();await first.runner.idle();await first.host.close();
 const job=h.jobs.recoverable("spec")[0]!;expect(job.payload).toMatchObject({recoverable:false});
 const model=new ScriptedModel([]),second=h.make(model);second.runner.recover();second.host.turns.recover();await second.runner.idle();await second.host.turns.whenIdle();
 expect(h.jobs.get(job.id)?.status).toBe("blocked");expect(model.requests).toHaveLength(0);
});
it("reconciles an operation-key receipt without leaving its durable job active",async()=>{
 const h=fixture();let captured:unknown,id="";let first:ReturnType<typeof h.make>;
 first=h.make(new ScriptedModel([[text("finished once"),stop]]),3,()=>{
  const job=h.jobs.recoverable("spec")[0]!;id=job.id;captured=structuredClone(job.checkpoint);first.runner.close();
 });
 const run=first.runner.startTask({id:"demo",task:"1"},{operationKey:"a3ce8150-e6ed-4df2-80cc-42b03b02afc7"});if(!run.ok)throw Error(run.error.message);await run.value.done;await first.host.close();
 h.db.prepare("UPDATE jobs SET checkpoint=?,status='running',lease_owner=NULL,lease_until=NULL WHERE id=?").run(JSON.stringify(captured),id);
 const model=new ScriptedModel([]),second=h.make(model);second.runner.recover();second.host.turns.recover();await second.runner.idle();
 expect(h.jobs.get(id)?.status).toBe("completed");expect(model.requests).toHaveLength(0);expect(h.counts()).toEqual({pre:1,verified:2});
});
