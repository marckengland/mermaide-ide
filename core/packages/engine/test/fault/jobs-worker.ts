import { writeSync } from "node:fs";
import { Engine } from "../../src/index.ts";
import { createJobStore, createSessionStore, createTurnStore, migrate, openDatabase } from "@mermaide/storage";
import { call, ScriptedModel, stop, text, toolCalls } from "../support/scripted.ts";
const [boundary,file]=process.argv.slice(2);
if (!file) throw Error("Missing fixture database");
const db=openDatabase(file);migrate(db);
const jobs=createJobStore(db),sessions=createSessionStore(db),turns=createTurnStore(db);
const model=new ScriptedModel([[call("delegate","task",{description:"durable child",prompt:"Finish the child",agent:"general"}),toolCalls],[text("child done"),stop],[text("parent done"),stop]]);
const engine=new Engine({jobs,sessions,turns,model,subagents:true});
const session=engine.createSession({title:"Crash fixture",mode:"autopilot"});if(!session.ok)throw Error();
let turnId="";
function crashPoint() {
  writeSync(1,JSON.stringify({sessionId:session.ok ? session.value.id : "",turnId})+"\n");
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0);
}
const assign=jobs.assign.bind(jobs),dispatch=jobs.dispatched.bind(jobs),accept=engine.acceptDelegationReturn.bind(engine);
jobs.assign=input=>{if(boundary==="before-commit")crashPoint();return assign(input);};
jobs.dispatched=id=>{if(boundary==="before-dispatch")crashPoint();dispatch(id);};
engine.acceptDelegationReturn=(id,child,result)=>{
  if(boundary==="before-return")crashPoint();
  const accepted=accept(id,child,result);
  if(boundary==="after-return")crashPoint();
  return accepted;
};
const turn=engine.turns.submit(session.value.id,{prompt:"Delegate once"});if(!turn.ok)throw Error();
turnId=turn.value.id;
