import {CommandRunner} from "@mermaide/hooks";
import {existsSync,mkdtempSync,rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import { BuiltinDecisionBackend, DECISION_STEP, DecisionService, Engine, type DecisionAdvisor, type DecisionLog, type EngineDeps } from "@mermaide/engine";
import { afterEach,expect,it } from "vitest";
import { MonitorDefinition, TurnId, type DecisionMode } from "@mermaide/protocol";
import { createJobStore,createMonitorStore,openDatabase,migrate,createSessionStore,createTurnStore } from "@mermaide/storage";
import { ScriptedModel,text,stop,call,toolCalls,tool,forever, type ScriptStep } from "../../../engine/test/support/scripted.ts";
import { createDecisionAdvisor } from "../../src/decision-runtime.ts";
import { createMonitorRuntime } from "../../src/monitors/runtime.ts";
const cleanups:(()=>Promise<void>)[]=[];afterEach(async()=>{for(const close of cleanups.splice(0))await close();});
function fixture(options:Partial<EngineDeps>={},runner?:Pick<CommandRunner,"run">, decisions?: DecisionAdvisor){const model=options.model instanceof ScriptedModel?options.model:new ScriptedModel([[text("Investigated."),stop]]),db=openDatabase(":memory:");migrate(db);const jobs=createJobStore(db),h={db,engine:new Engine({...options,model,jobs,sessions:createSessionStore(db),turns:createTurnStore(db)})};let now=0,commands=0,allowed=true;const store=createMonitorStore(h.db),events:unknown[]=[];
 const runtime=createMonitorRuntime({workspace:process.cwd(),engine:h.engine,jobs,store,clock:()=>now,...(decisions ? { decisions } : {}),policy:{evaluate:()=>({decision:allowed?"allow":"deny",reason:"fixture",suggestions:[]})},runner:runner??{run:async()=>{commands++;return {kind:"exited",code:1,stdout:"safe observation",stderr:"",sandboxed:true};}},approve:async()=>({kind:"allowed"}),readAllowed:()=>true,fetch:async()=>new Response("healthy"),credential:async()=>"unused",redact:value=>value,notify:event=>{events.push(event);}});
 cleanups.push(async()=>{await runtime.service.close();await h.engine.close();h.db.close();});
 return {h,model,runtime,store,jobs,events,advance:()=>{now+=60_001;},deny:()=>{allowed=false;},commands:()=>commands};}
it("executes admitted command checks without a provider and runs one supervised agent only after a match",async()=>{
 const f=fixture();const def={name:"Monitor",schedule:{everySeconds:60},check:{kind:"command",command:"fixture-check"},condition:{kind:"exit",code:1},onTrigger:{kind:"notify"}};
 f.runtime.create(MonitorDefinition.parse(def));f.advance();await f.runtime.service.tick();expect(f.commands()).toBe(1);expect(f.model.requests).toHaveLength(0);
 const agent=f.runtime.create(MonitorDefinition.parse({...def,onTrigger:{kind:"run-agent",agent:"build",prompt:"Investigate the check"}}));f.advance();await f.runtime.service.tick();expect(f.model.requests).toHaveLength(1);expect(f.h.engine.getSession(agent.sessionId)).toMatchObject({ok:true,value:{mode:"supervised"}});
 f.advance();await f.runtime.service.tick();expect(f.model.requests).toHaveLength(1);
});
it("blocks denied monitor commands without execution or model calls",async()=>{const f=fixture();f.deny();const item=f.runtime.create(MonitorDefinition.parse({name:"Denied",schedule:{everySeconds:60},check:{kind:"command",command:"danger"},condition:{kind:"exit",code:0},onTrigger:{kind:"notify"}}));f.advance();await f.runtime.service.tick();expect(f.commands()).toBe(0);expect(f.model.requests).toHaveLength(0);expect(f.store.get(item.id)?.outcome).toBe("failed");expect(f.events).toHaveLength(1);});

it("keeps the monitor parent viable through supervised review and a later trigger",async()=>{
 const model=new ScriptedModel([[call("edit","edit",{}),toolCalls],[text("Edited."),stop],[text("Second investigation."),stop]]);
 const f=fixture({model,tools:[tool({name:"edit",effect:"side-effect",permissions:()=>[],run:async()=>({output:"Edited",editedFiles:["file.ts"]})})],review:{reject:async()=>({ok:true,value:undefined})}});
 let observed!:()=>void;const seen=new Promise<void>(resolve=>{observed=resolve;});const get=f.h.engine.turns.get.bind(f.h.engine.turns);f.h.engine.turns.get=id=>{const reply=get(id);if(reply.ok&&reply.value.state==="awaiting_review")observed();return reply;};
 const item=f.runtime.create(MonitorDefinition.parse({name:"Review",schedule:{everySeconds:60},check:{kind:"command",command:"check"},condition:{kind:"exit",code:1},onTrigger:{kind:"run-agent",agent:"build",prompt:"Investigate"}}));f.advance();const pending=f.runtime.service.tick();
 try{
  let turn;for(let n=0;n<100;n++){const list=f.h.engine.turns.list(item.sessionId);turn=list.ok?list.value[0]:undefined;if(turn?.state==="awaiting_review")break;await new Promise(resolve=>setTimeout(resolve,5));}
  expect(turn?.state).toBe("awaiting_review");await seen;const parent=f.store.get(item.id)?.activeJob;expect(parent).not.toBeNull();expect(f.jobs.get(parent!)?.status).not.toBe("completed");
  f.jobs.pause(true);expect(await f.h.engine.turns.reviewTurn(turn!.id,{decision:"approve"})).toMatchObject({ok:true,value:{state:"completed"}});await pending;expect(f.store.get(item.id)?.outcome).toBe("triggered");f.jobs.pause(false);
  // Re-enable is an explicit rearm, then the next occurrence submits a new normal turn.
  f.runtime.control(item.id,{revision:1,enabled:true});f.advance();await f.runtime.service.tick();expect(model.requests).toHaveLength(3);expect(f.store.get(item.id)?.outcome).toBe("triggered");
 }finally{await f.runtime.service.close();await pending;}
});

it("disabling a monitor during sandbox preparation prevents its actual command spawn",async()=>{
 const root=mkdtempSync(join(tmpdir(),"monitor-disable-")),marker=join(root,"effect");let ready!:()=>void,resume!:()=>void;const started=new Promise<void>(resolve=>{ready=resolve;}),hold=new Promise<void>(resolve=>{resume=resolve;});
 const runner=new CommandRunner({profile:()=>({readOnly:[],writable:[],network:{kind:"none"},denyRead:{home:root,patterns:[],paths:[]}}),secrets:{prepare:async input=>({ok:true,value:{command:input.command!,env:{},names:[]}})},sandbox:{wrap:async target=>{ready();await hold;return {...target,command:target.file,sandboxed:false,release:async()=>{}};}}});
 const f=fixture({},runner),command=process.platform==="win32"?`New-Item -ItemType File '${marker.replaceAll("'","''")}'`:`touch '${marker.replaceAll("'","'\\''")}'`;
 const item=f.runtime.create(MonitorDefinition.parse({name:"Disable",schedule:{everySeconds:60},check:{kind:"command",command},condition:{kind:"exit",code:0},onTrigger:{kind:"notify"}}));f.advance();const pending=f.runtime.service.tick();
 try{await started;f.runtime.control(item.id,{revision:1,enabled:false});resume();await pending;expect(existsSync(marker)).toBe(false);expect(f.model.requests).toHaveLength(0);expect(f.events).toEqual([]);expect(f.store.get(item.id)).toMatchObject({enabled:false,outcome:"cancelled"});}finally{resume();await pending;rmSync(root,{recursive:true,force:true});}
});

const matchingMonitor = MonitorDefinition.parse({ name: "Health", schedule: { everySeconds: 60 }, check: { kind: "command", command: "check" }, condition: { kind: "exit", code: 1 }, onTrigger: { kind: "notify" } });
const prediction = (withhold: number): ScriptStep => [text(JSON.stringify({ answers: { q0: { selected: withhold > 0.5 ? "1" : "0", probabilities: { "0": 1 - withhold, "1": withhold } } } })), stop];

function decisionFixture(mode: DecisionMode, steps: ScriptStep[], timeoutMs = 1000, reject?: (reason: string) => void) {
 const model = new ScriptedModel(steps), records: DecisionLog[] = [];
 let localOnly = false;
 const service = new DecisionService({
  settings: () => ({ mode, timeoutMs }),
  backend: () => new BuiltinDecisionBackend({ identity: "test", local: true, open: async () => ({ client: model, model: () => "fixture/decision" }) }),
  redact: value => value.replaceAll("PRIVATE_CANARY", "[redacted]"),
  record: row => { records.push(row); },
  ...(reject ? { reject: (_id, reason) => reject(reason) } : {}),
 });
 cleanups.push(async () => { service.close(); });
 const advisor = createDecisionAdvisor(service, { workspaceHash: "fixture", localOnly: () => localOnly });
 return { records, model, advisor, makeLocal: () => { localOnly = true; } };
}

it("dispatches the first monitor observation with its own auxiliary trace and withholds the matching action", async () => {
 const d = decisionFixture("on", [prediction(0.95)]);
 const f = fixture({}, { run: async () => ({ kind: "exited", code: 1, stdout: "PRIVATE_CANARY " + "\0".repeat(9000), stderr: "", sandboxed: true }) }, d.advisor);
 const item = f.runtime.create(matchingMonitor);
 expect(f.h.engine.turns.list(item.sessionId)).toMatchObject({ ok: true, value: [] });
 f.advance();
 await f.runtime.service.tick();
 expect(d.model.requests).toHaveLength(1);
 const request = d.model.requests[0]!;
 expect(request).toMatchObject({ sessionId: item.sessionId, step: DECISION_STEP, tools: [] });
 expect(TurnId.safeParse(request.turnId).success).toBe(true);
 expect(JSON.stringify(request.messages)).toContain("[redacted]");
 expect(JSON.stringify(request.messages)).not.toContain("PRIVATE_CANARY");
 expect(d.records).toMatchObject([{ point: "monitor_trigger", sessionId: item.sessionId, turnId: request.turnId, messageId: null, acted: true, effective: { withhold: true } }]);
 expect(JSON.stringify(d.records)).not.toContain("[redacted]");
 expect(f.h.engine.turns.list(item.sessionId)).toMatchObject({ ok: true, value: [] });
 expect(f.store.get(item.id)).toMatchObject({ outcome: "clear", lastMatched: true, triggerCount: 0 });
 expect(f.events).toEqual([]);
 f.advance();
 await f.runtime.service.tick();
 expect(d.model.requests).toHaveLength(1);
 expect(f.events).toEqual([]);
});

it.each([
 { mode: "off", step: prediction(0.95), reason: "off", dispatches: 0, timeout: 1000 },
 { mode: "shadow", step: prediction(0.95), reason: "shadow", dispatches: 1, timeout: 1000 },
 { mode: "on", step: prediction(0.79), reason: "low_confidence", dispatches: 1, timeout: 1000 },
 { mode: "on", step: async function* () { await forever(); }, reason: "timeout", dispatches: 1, timeout: 15 },
] as const)("uses the deterministic monitor condition on $reason", async ({ mode, step, reason, dispatches, timeout }) => {
 const d = decisionFixture(mode, [step], timeout), f = fixture({}, undefined, d.advisor);
 const item = f.runtime.create(matchingMonitor);
 f.advance();
 await f.runtime.service.tick();
 expect(d.model.requests).toHaveLength(dispatches);
 expect(d.records).toMatchObject([{ point: "monitor_trigger", acted: false, reason, effective: { withhold: false } }]);
 expect(f.store.get(item.id)).toMatchObject({ outcome: "triggered", triggerCount: 1 });
 expect(f.events).toHaveLength(1);
});

it("requires a successful matching rising edge and retains command permissions", async () => {
 const d = decisionFixture("on", [prediction(0.01)]);
 const f = fixture({}, undefined, async (request, context) => {
  const reply = await d.advisor(request, context);
  f.deny();
  return reply;
 });
 const unmatched = f.runtime.create(MonitorDefinition.parse({ ...matchingMonitor, condition: { kind: "exit", code: 0 } }));
 f.advance();
 await f.runtime.service.tick();
 expect(f.store.get(unmatched.id)?.outcome).toBe("clear");
 expect(d.model.requests).toHaveLength(0);
 const matched = f.runtime.create(MonitorDefinition.parse({ ...matchingMonitor, onTrigger: { kind: "run-command", command: "fix" } }));
 f.advance();
 await f.runtime.service.tick();
 expect(d.model.requests).toHaveLength(1);
 expect(f.commands()).toBe(3);
 expect(f.store.get(matched.id)).toMatchObject({ outcome: "failed", triggerCount: 0 });
 const denied = f.runtime.create(matchingMonitor);
 f.advance();
 await f.runtime.service.tick();
 expect(f.store.get(denied.id)?.outcome).toBe("failed");
 expect(d.model.requests).toHaveLength(1);
});

it.each(["revision", "stop", "close"] as const)("discards and drains an active monitor decision on %s", async kind => {
 let dispatched!: (signal: AbortSignal) => void;
 const started = new Promise<AbortSignal>(resolve => { dispatched = resolve; });
 const d = decisionFixture("on", [async function* (_request, signal) { dispatched(signal); await forever(); }]);
 const f = fixture({}, undefined, d.advisor), item = f.runtime.create(matchingMonitor);
 f.advance();
 const pending = f.runtime.service.tick();
 const signal = await Promise.race([started, pending.then(() => { throw new Error("Monitor finished before dispatching its decision"); })]);
 if (kind === "revision") f.runtime.control(item.id, { revision: item.revision, enabled: true });
 else if (kind === "stop") {
  const job = f.store.get(item.id)!.activeJob!;
  f.jobs.cancel(job, 60_001);
  f.runtime.service.cancelJob(job);
 } else await f.runtime.service.close();
 await pending;
 expect(signal.aborted).toBe(true);
 expect(f.events).toEqual([]);
 expect(f.store.get(item.id)?.triggerCount).toBe(0);
 if (kind === "revision") expect(f.store.get(item.id)).toMatchObject({ revision: item.revision + 1, outcome: "idle" });
 if (kind === "stop") expect(f.store.get(item.id)).toMatchObject({ activeJob: null, enabled: false, outcome: "cancelled" });
 if (kind === "close") expect(f.jobs.recoverable("monitor")[0]?.checkpoint).toEqual({ stage: "check" });
});

it("releases the auxiliary monitor scope after each occurrence", async () => {
 const total = 129;
 const d = decisionFixture("on", Array.from({ length: total }, () => prediction(0.95)));
 const f = fixture({}, undefined, d.advisor);
 let item = f.runtime.create(matchingMonitor);
 for (let n = 0; n < total; n++) {
  f.advance();
  await f.runtime.service.tick();
  item = f.runtime.control(item.id, { revision: item.revision, enabled: true });
 }
 expect(d.model.requests).toHaveLength(total);
 expect(new Set(d.model.requests.map(request => request.turnId)).size).toBe(total);
 expect(f.events).toEqual([]);
});

it.each([true, false])("requires a durable locality rejection before using the monitor fallback (receipt writable: %s)", async writable => {
 const reasons: string[] = [];
 const d = decisionFixture("on", [prediction(0.95)], 1000, reason => {
  reasons.push(reason);
  if (!writable) throw new Error("The decision receipt store is unavailable");
 });
 const f = fixture({}, undefined, async (request, context) => {
  const result = await d.advisor(request, context);
  d.makeLocal();
  return result;
 });
 const item = f.runtime.create(matchingMonitor);
 f.advance();
 await f.runtime.service.tick();
 expect(d.records[0]).toMatchObject({ acted: true, effective: { withhold: true } });
 expect(reasons).toEqual(["local_only"]);
 expect(f.store.get(item.id)).toMatchObject({ outcome: writable ? "triggered" : "failed", triggerCount: writable ? 1 : 0 });
 expect(f.events).toMatchObject([{ reason: writable ? "triggered" : "failed" }]);
});
