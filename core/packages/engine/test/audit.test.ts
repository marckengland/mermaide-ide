import { afterEach, expect, it, vi } from "vitest";
import { AuditUnavailable } from "@mermaide/storage";
import type { AuditInput } from "@mermaide/protocol";
import { call, harness, ScriptedModel, stop, text, tool, toolCalls, type Harness } from "./support/scripted.ts";
const hs:Harness[]=[];afterEach(async()=>{for(const h of hs.splice(0)){await h.engine.turns.close();h.db.close();}});
async function until(check:()=>boolean){for(let i=0;i<300;i++){if(check())return;await new Promise(r=>setTimeout(r,5));}throw Error("audit state not reached");}
it("refuses turn admission before a model request when audit is unavailable",()=>{
 const model=new ScriptedModel([[text("never"),stop]]),h=harness({model,audit:()=>{throw new AuditUnavailable();}});hs.push(h);
 expect(h.engine.turns.submit(h.sessionId,{prompt:"secret prompt"})).toMatchObject({ok:false,error:{kind:"unavailable"}});expect(model.requests).toHaveLength(0);
});
it("rechecks audit after tool admission and prevents execution while retaining Stop",async()=>{
 let effects=0;const records:AuditInput[]=[];const model=new ScriptedModel([[call("private-call","write"),toolCalls],[text("done"),stop]]);
 const h=harness({model,tools:[tool({name:"write",effect:"side-effect",run:async()=>{effects++;return{output:"changed"};}})],audit:input=>{records.push(input);if(input.kind==="tool.state")throw new AuditUnavailable();}});hs.push(h);
 const reply=h.engine.turns.submit(h.sessionId,{prompt:"change"});if(!reply.ok)throw Error(reply.error.message);
 await until(()=>records.some(r=>r.kind==="tool.state"));await until(()=>{const turn=h.engine.turns.get(reply.value.id);return turn.ok&&["failed","completed","interrupted"].includes(turn.value.state);});
 expect(effects).toBe(0);expect(records.find(r=>r.kind==="tool.state")).toMatchObject({phase:"intent",action:"write"});expect(JSON.stringify(records)).not.toContain("private-call");expect(()=>h.engine.turns.abort(reply.value.id)).not.toThrow();
});
it.each(["startup","periodic"])("keeps recovery and Stop available when an unfinished durable job cannot record its new lease: %s",async boundary=>{
 const {Engine}=await import("../src/index.ts"),{openDatabase,migrate,createSessionStore,createTurnStore,createJobStore}=await import("@mermaide/storage");
 const interval=vi.spyOn(globalThis,"setInterval");const db=openDatabase(":memory:");migrate(db);let unavailable=false;const jobs=createJobStore(db,()=>{if(unavailable)throw new AuditUnavailable();}),store=createTurnStore(db),model=new ScriptedModel([]),engine=new Engine({sessions:createSessionStore(db),turns:store,jobs,model});const tick=interval.mock.calls.find(call=>call[1]===3000)![0] as ()=>void;interval.mockRestore();const created=engine.createSession({});if(!created.ok)throw Error(created.error.message);const sessionId=created.value.id;hs.push({db,engine,store,sessionId});
 const submitted=engine.turns.submit(sessionId,{prompt:"pending restart fixture"},undefined,undefined,true);if(!submitted.ok)throw Error(submitted.error.message);unavailable=true;
 expect(()=>boundary==="startup"?engine.turns.recover():tick()).not.toThrow();expect(model.requests).toHaveLength(0);expect(engine.turns.get(submitted.value.id)).toMatchObject({ok:true,value:{state:"queued"}});expect(engine.turns.abort(submitted.value.id)).toMatchObject({ok:true,value:{state:"interrupted"}});expect(jobs.forTurn(submitted.value.id)?.status).toBe("cancelled");
});
