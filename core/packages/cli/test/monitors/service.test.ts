import { afterEach, expect, it } from "vitest";
import { MonitorDefinition } from "@mermaide/protocol";
import { createJobStore, createMonitorStore, migrate, openDatabase } from "@mermaide/storage";
import { MonitorService, matchesCondition } from "../../src/monitors/service.ts";
const cleanups:(()=>void|Promise<void>)[]=[];afterEach(async()=>{for(const close of cleanups.splice(0))await close();});
function fixture(action: "notify"|"run-command"|"run-agent"="notify"){
 const db=openDatabase(":memory:");migrate(db);let now=0,checks=0,commands=0,agents=0;const events:unknown[]=[];
 const store=createMonitorStore(db),jobs=createJobStore(db);
 const definition=MonitorDefinition.parse({name:"Health",schedule:{everySeconds:60},check:{kind:"command",command:"check"},condition:{kind:"exit",code:1},onTrigger:action==="notify"?{kind:action}:action==="run-command"?{kind:action,command:"fix"}:{kind:action,agent:"build",prompt:"Investigate"}});
 const item=store.create(definition,"ses_00000000000000000000000000",now);
 let code=0;const ports={check:async()=>{checks++;return {exitCode:code,text:"sample"};},command:async()=>{commands++;},startAgent:()=>{agents++;return "trn_00000000000000000000000000";},agentState:()=>"completed",abortAgent:()=>{},notify:(event:unknown)=>{events.push(event);}};
 const service=new MonitorService({store,jobs,ports,clock:()=>now});cleanups.push(async()=>{await service.close();db.close();});
 return {store,jobs,item,service,ports,events,setCode:(value:number)=>{code=value;},advance:(value=60_001)=>{now+=value;},counts:()=>({checks,commands,agents})};
}
it("evaluates literal conditions and treats the first changed sample as a baseline",()=>{
 expect(matchesCondition({kind:"changed"},{text:"one"},null).matched).toBe(false);
 const first=matchesCondition({kind:"changed"},{text:"one"},null);
 expect(matchesCondition({kind:"changed"},{text:"two"},first.fingerprint).matched).toBe(true);
 expect(matchesCondition({kind:"contains",text:".*"},{text:"anything"},null).matched).toBe(false);
 expect(matchesCondition({kind:"exists",value:false},{exists:false},null).matched).toBe(true);
 expect(matchesCondition({kind:"status",code:503},{status:503},null).matched).toBe(true);
 expect(matchesCondition({kind:"state",value:"merged"},{state:"merged"},null).matched).toBe(true);
});
it("stays silent for clear checks, triggers once, and rearms after recovery",async()=>{
 const h=fixture();h.advance();await h.service.tick();expect(h.events).toEqual([]);expect(h.counts()).toEqual({checks:1,commands:0,agents:0});
 h.setCode(1);h.advance();await h.service.tick();expect(h.events).toHaveLength(1);
 h.advance();await h.service.tick();expect(h.events).toHaveLength(1);
 h.setCode(0);h.advance();await h.service.tick();h.setCode(1);h.advance();await h.service.tick();expect(h.events).toHaveLength(2);expect(h.store.get(h.item.id)?.triggerCount).toBe(2);
});
it("runs command actions without an agent and agent actions only on a match",async()=>{
 for(const action of ["run-command","run-agent"] as const){const h=fixture(action);h.advance();await h.service.tick();expect(h.counts()).toEqual({checks:1,commands:0,agents:0});h.setCode(1);h.advance();await h.service.tick();expect(h.counts()).toEqual({checks:2,commands:action==="run-command"?1:0,agents:action==="run-agent"?1:0});}
});
it("honours queue pause and rejects results from a disabled occurrence",async()=>{
 const h=fixture();h.setCode(1);h.jobs.pause(true);h.advance();await h.service.tick();expect(h.counts().checks).toBe(0);h.jobs.pause(false);
 let release!:(value:{exitCode:number})=>void;h.ports.check=()=>new Promise(resolve=>{release=value=>resolve({...value,text:"sample"});});const running=h.service.tick();await Promise.resolve();h.service.control(h.item.id,1,false);release({exitCode:1});await running;
 expect(h.events).toEqual([]);expect(h.store.get(h.item.id)).toMatchObject({enabled:false,triggerCount:0});
});
it("blocks an uncertain command after restart rather than running it twice",async()=>{
 const h=fixture();h.advance();const run=h.store.begin(h.item.id,60_001)!;const lease=h.jobs.claim(run.jobId,"dead-worker",60_001)!;h.jobs.checkpoint(run.jobId,lease,{stage:"check"},60_001);h.advance();await h.service.tick();
 expect(h.counts()).toEqual({checks:0,commands:0,agents:0});expect(h.store.get(h.item.id)).toMatchObject({enabled:false,outcome:"uncertain"});expect(h.events).toHaveLength(1);expect(h.jobs.get(run.jobId)?.status).toBe("blocked");
});
it("deduplicates errors until a successful check, then reports a new error",async()=>{
 const h=fixture();const normal=h.ports.check;h.ports.check=async()=>{throw Error("private failure");};h.advance();await h.service.tick();h.advance();await h.service.tick();expect(h.events).toHaveLength(1);expect(JSON.stringify(h.events)).not.toContain("private failure");h.ports.check=normal;h.advance();await h.service.tick();h.ports.check=async()=>{throw Error("new failure");};h.advance();await h.service.tick();expect(h.events).toHaveLength(2);
});

it("does not repeat a failed action while its triggering condition stays true",async()=>{
 const h=fixture("run-command");let attempts=0;h.ports.command=async()=>{attempts++;throw Error("failed action");};h.setCode(1);h.advance();await h.service.tick();h.advance();await h.service.tick();expect(attempts).toBe(1);expect(h.events).toHaveLength(1);
});
it("rejoins a persisted agent occurrence after restart without resubmitting the agent",async()=>{
 const h=fixture("run-agent");h.setCode(1);let started!:()=>void;const ready=new Promise<void>(resolve=>{started=resolve;});h.ports.agentState=()=>{started();return "calling_model";};h.advance();const running=h.service.tick();await ready;await h.service.close();await running;
 expect(h.counts()).toEqual({checks:1,commands:0,agents:1});expect(h.store.get(h.item.id)?.activeJob).not.toBeNull();
 h.ports.agentState=()=>"completed";const recovered=new MonitorService({store:h.store,jobs:h.jobs,ports:h.ports,clock:()=>60_002});try{await recovered.tick();expect(h.counts()).toEqual({checks:1,commands:0,agents:1});expect(h.store.get(h.item.id)).toMatchObject({activeJob:null,outcome:"triggered",triggerCount:1});}finally{await recovered.close();}
});
it("treats changed samples as distinct events and avoids catch-up runs",async()=>{
 const h=fixture();const definition=MonitorDefinition.parse({...h.item.definition,condition:{kind:"changed"}});const item=h.store.create(definition,h.item.sessionId,0);h.service.control(h.item.id,1,false);let value="first";h.ports.check=async()=>({text:value,exitCode:0});h.advance(600_001);await h.service.tick();expect(h.events).toHaveLength(0);value="second";h.advance();await h.service.tick();expect(h.events).toHaveLength(1);value="third";h.advance();await h.service.tick();expect(h.events).toHaveLength(2);expect(h.store.get(item.id)?.runCount).toBe(3);
});
