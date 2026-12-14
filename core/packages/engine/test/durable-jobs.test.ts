import { afterEach, expect, it } from "vitest";
import { createJobStore, createSessionStore, createTurnStore, migrate, openDatabase } from "@mermaide/storage";
import { Engine, AgentRegistry, type EngineDeps } from "../src/index.ts";
import { call, ScriptedModel, stop, text, tool, toolCalls, untilAborted } from "./support/scripted.ts";

const databases: ReturnType<typeof openDatabase>[] = [];
afterEach(() => { for (const db of databases.splice(0)) db.close(); });
function fixture() {
  const db = openDatabase(":memory:"); migrate(db); databases.push(db);
  const jobs = createJobStore(db), sessions = createSessionStore(db), turns = createTurnStore(db);
  const make = (model: ScriptedModel, extra: Partial<EngineDeps> = {}) => new Engine({ sessions, turns, jobs, model, subagents: true, ...extra });
  return { db, jobs, sessions, turns, make };
}
it("commits child intent before dispatch and resumes an editing delegation after shutdown without a second child", async () => {
  const h = fixture();
  let started!: () => void;
  const waiting = new Promise<void>(resolve => { started = resolve; });
  const first = new ScriptedModel([
    [call("delegate", "task", { description: "Inspect", prompt: "Inspect safely", agent: "general" }), toolCalls],
    async function* (request, signal) {
      const child = h.jobs.forTurn(request.turnId)!;
      const parentCall = h.turns.toolCallsForTurn(h.turns.listTurns(h.sessions.get(request.sessionId)!.parent!.sessionId)[0]!.id)[0]!;
      expect(h.jobs.delegation(parentCall.id)).toMatchObject({ childTurn: request.turnId });
      expect(child.payload).toBeDefined();
      started(); await untilAborted(signal);
    },
  ]);
  const engine = h.make(first);
  const session = engine.createSession({ mode: "autopilot" }); if (!session.ok) throw Error(session.error.message);
  const submitted = engine.turns.submit(session.value.id, { prompt: "Delegate" }); if (!submitted.ok) throw Error(submitted.error.message);
  await waiting;
  const child = engine.listSessions().find(item => item.parent !== null)!;
  const childTurn = h.turns.listTurns(child.id)[0]!;
  await engine.close();
  expect(h.turns.getTurn(childTurn.id)?.state).toBe("calling_model");
  const second = new ScriptedModel([[text("Child report"), stop], [text("Parent report"), stop]]);
  const recovered = h.make(second);
  recovered.turns.recover(); await recovered.turns.whenIdle();
  expect(h.turns.getTurn(submitted.value.id)?.state).toBe("completed");
  expect(recovered.listSessions().filter(item => item.parent !== null).map(item => item.id)).toEqual([child.id]);
  expect(h.turns.listTurns(child.id).map(item => item.id)).toEqual([childTurn.id]);
  const parentCall = h.turns.toolCallsForTurn(submitted.value.id)[0]!;
  const assignment = h.jobs.delegation(parentCall.id)!;
  expect(assignment.state).toBe("returned");
  expect(h.turns.turnMessages(submitted.value.id).flatMap(item => item.content).filter(part => part.type === "tool-result")).toHaveLength(1);
  expect(() => h.jobs.acceptReturn(parentCall.id, assignment.attempt, childTurn.id, { output: "late" })).toThrow();
  await recovered.close();
});
it("keeps dispatch paused across recovery and resumes on explicit wake", async () => {
  const h = fixture(), model = new ScriptedModel([[text("done"), stop]]);
  h.jobs.pause(true);
  const engine = h.make(model), session = engine.createSession({}); if (!session.ok) throw Error();
  const turn = engine.turns.submit(session.value.id, { prompt: "queued" }); if (!turn.ok) throw Error();
  await engine.turns.whenIdle(); expect(model.requests).toHaveLength(0);
  expect(h.jobs.forTurn(turn.value.id)?.status).toBe("queued");
  h.jobs.pause(false); engine.turns.wake(); await engine.turns.whenIdle();
  expect(h.turns.getTurn(turn.value.id)?.state).toBe("completed");
  await engine.close();
});
it("allows explicit user resume after interruption while retaining the admitted snapshot",async()=>{
 const h=fixture();let ready!:()=>void;const started=new Promise<void>(resolve=>{ready=resolve;});
 const model=new ScriptedModel([async function*(_request,signal){ready();await untilAborted(signal);},[text("resumed"),stop]]);
 const engine=h.make(model),session=engine.createSession({mode:"autopilot"});if(!session.ok)throw Error();
 const turn=engine.turns.submit(session.value.id,{prompt:"work"});if(!turn.ok)throw Error();await started;
 engine.turns.abort(turn.value.id);await engine.turns.whenIdle();
 expect(h.turns.getTurn(turn.value.id)?.state).toBe("interrupted");
 expect(engine.turns.resume(turn.value.id).ok).toBe(true);await engine.turns.whenIdle();
 expect(h.turns.getTurn(turn.value.id)?.state).toBe("completed");expect(model.requests).toHaveLength(2);
 await engine.close();
});

it("persists cancellation before a late child return and never resumes the parent", async () => {
 const h=fixture(); let started!:()=>void;const waiting=new Promise<void>(resolve=>{started=resolve;});
 const model=new ScriptedModel([[call("delegate","task",{description:"wait",prompt:"wait",agent:"general"}),toolCalls],async function*(_request,signal){started();await untilAborted(signal);}]);
 const engine=h.make(model),session=engine.createSession({mode:"autopilot"});if(!session.ok)throw Error();
 const turn=engine.turns.submit(session.value.id,{prompt:"delegate"});if(!turn.ok)throw Error();await waiting;
 const item=h.jobs.delegation(h.turns.toolCallsForTurn(turn.value.id)[0]!.id)!;
 engine.turns.abort(turn.value.id);await engine.turns.whenIdle();
 expect(h.jobs.forTurn(turn.value.id)?.status).toBe("cancelled");
 expect(h.jobs.forTurn(item.childTurn)?.status).toBe("cancelled");
 expect(h.turns.getTurn(turn.value.id)?.state).toBe("interrupted");
 expect(()=>h.jobs.acceptReturn(item.callId,item.attempt,item.childTurn,{output:"late"})).toThrow();
 expect(model.requests).toHaveLength(2);await engine.close();
});
it("accepts a duplicate return idempotently while the parent is active and rejects a different attempt",async()=>{
 const h=fixture();let original:unknown;
 const model=new ScriptedModel([
  [call("delegate","task",{description:"once",prompt:"report",agent:"general"}),toolCalls],
  [text("child once"),stop],
  async function*(){
   const parent=h.jobs.list().find(job=>job.kind==="turn")!,call=h.turns.toolCallsForTurn(parent.turnId as never)[0]!,assignment=h.jobs.delegation(call.id)!;
   original=assignment.result;
   expect(h.jobs.acceptReturn(call.id,assignment.attempt,assignment.childTurn,{output:"replacement"})).toEqual(original);
   expect(()=>h.jobs.acceptReturn(call.id,"old-attempt",assignment.childTurn,{output:"stale"})).toThrow();
   yield text("parent once");yield stop;
  },
 ]);
 const engine=h.make(model),session=engine.createSession({title:"once",mode:"autopilot"});if(!session.ok)throw Error();
 const turn=engine.turns.submit(session.value.id,{prompt:"delegate once"});if(!turn.ok)throw Error();
 await engine.turns.whenIdle();expect(original).toMatchObject({output:expect.stringContaining("child once")});
 expect(h.turns.turnMessages(turn.value.id).flatMap(message=>message.content).filter(part=>part.type==="tool-result")).toHaveLength(1);
 await engine.close();
});
it("does not recover unrelated workspace work inside an invocation-owned Core",async()=>{
 const h=fixture();h.jobs.pause(true);
 const normal=h.make(new ScriptedModel([])),session=normal.createSession({title:"workspace"});if(!session.ok)throw Error();
 const turn=normal.turns.submit(session.value.id,{prompt:"workspace work"});if(!turn.ok)throw Error();await normal.close();
 const model=new ScriptedModel([[text("unexpected"),stop]]),invocation=h.make(model,{jobRecovery:false});
 h.jobs.pause(false);invocation.turns.recover();await invocation.turns.whenIdle();
 expect(model.requests).toHaveLength(0);expect(h.turns.getTurn(turn.value.id)?.state).toBe("queued");
 await invocation.close();
});
it("refuses recovery of invocation-owned turns under a later ordinary Core",async()=>{
 const h=fixture();h.jobs.pause(true);
 const invocation=h.make(new ScriptedModel([]),{jobRecovery:false}),session=invocation.createSession({title:"CI"});if(!session.ok)throw Error();
 const turn=invocation.turns.submit(session.value.id,{prompt:"bounded CI work"});if(!turn.ok)throw Error();await invocation.close();
 const model=new ScriptedModel([[text("must not escape CI policy or budget"),stop]]),ordinary=h.make(model);
 h.jobs.pause(false);ordinary.turns.recover();await ordinary.turns.whenIdle();
 expect(model.requests).toHaveLength(0);expect(h.turns.getTurn(turn.value.id)?.state).toBe("failed");
 await ordinary.close();
});
it.each([false,true])("restores exact custom restrictions or refuses changed MCP ownership (changed=%s)",async changed=>{
 const h=fixture(),agents=new AgentRegistry();
 const custom={name:"restricted",description:"fixture",identity:"admitted-revision",system:"read only",tools:"read-only" as const,toolTags:["read","mcp:private"],inlineServers:{private:"owner-v1"},permissionLayers:[{source:"workspace" as const,file:null,config:{version:1,rules:[{kind:"write",pattern:"**",decision:"deny"}]}}]};
 agents.replaceCustom([custom]);h.jobs.pause(true);
 const first=h.make(new ScriptedModel([]),{agents}),session=first.createSession({agent:"restricted"});if(!session.ok)throw Error();
 const turn=first.turns.submit(session.value.id,{prompt:"restricted"},[{source:"workspace",file:null,config:{version:1,rules:[{kind:"read",pattern:"private/**",decision:"deny"}]}}],["read"]);if(!turn.ok)throw Error();
 await first.close();if(changed)agents.replaceCustom([{...custom,inlineServers:{private:"owner-v2"}}]);
 const model=new ScriptedModel([[text("done"),stop]]),second=h.make(model,{agents});h.jobs.pause(false);second.turns.recover();await second.turns.whenIdle();
 expect(model.requests).toHaveLength(changed?0:1);
 expect(h.turns.getTurn(turn.value.id)?.state).toBe(changed?"failed":"completed");
 const snapshot=h.jobs.forTurn(turn.value.id)!.payload as {agent:{inheritedToolTags:string[];permissionLayers:unknown[];inlineServers:unknown}};
 expect(snapshot.agent.inheritedToolTags).toEqual(["read"]);expect(snapshot.agent.permissionLayers).toHaveLength(2);expect(snapshot.agent.inlineServers).toEqual({private:"owner-v1"});
 await second.close();
});

it.each(["approve","reject"] as const)("keeps cancellation durable while allowing the user to %s already-made changes",async decision=>{
 const h=fixture(),model=new ScriptedModel([[call("edit","edit",{}),toolCalls],[text("edited"),stop]]);
 const edit=tool({name:"edit",effect:"side-effect",permissions:()=>[],run:async()=>({output:"edited",editedFiles:["file.ts"]})});
 const engine=h.make(model,{tools:[edit],review:{reject:async()=>({ok:true,value:undefined})}}),session=engine.createSession({title:"review",mode:"supervised"});if(!session.ok)throw Error();
 const turn=engine.turns.submit(session.value.id,{prompt:"edit"});if(!turn.ok)throw Error();await engine.turns.whenIdle();
 expect(h.turns.getTurn(turn.value.id)?.state).toBe("awaiting_review");
 h.jobs.cancel(`turn:${turn.value.id}`,Date.now());engine.turns.abort(turn.value.id);
 expect(await engine.turns.reviewTurn(turn.value.id,{decision})).toMatchObject({ok:true,value:{state:"completed"}});
 expect(h.jobs.forTurn(turn.value.id)?.status).toBe("cancelled");expect(model.requests).toHaveLength(2);
 expect(engine.turns.listAttention({})).toMatchObject({ok:true,value:[]});await engine.close();
});
