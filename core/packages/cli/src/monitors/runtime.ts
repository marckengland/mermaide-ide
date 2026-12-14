import type { DecisionAdvisor, Engine } from "@mermaide/engine";
import { SessionId, TurnId, type MonitorDefinition } from "@mermaide/protocol";
import type { JobStore, MonitorStore } from "@mermaide/storage";
import type { CommandRun, CommandOutcome } from "@mermaide/hooks";
import { wrapUntrusted } from "@mermaide/policy";
import type { VerifierApproval, VerifierAsk } from "@mermaide/specs";
import { MonitorService, type MonitorContext, type MonitorPorts } from "./service.ts";
import { runMonitorCheck } from "./checks.ts";
interface Options {
 workspace:string;engine:Engine;jobs:JobStore;store:MonitorStore;clock?:()=>number;signal?:AbortSignal;decisions?:DecisionAdvisor;
 policy:{evaluate(action:{kind:"shell"|"network";target:string;cwd?:string}):{decision:"allow"|"ask"|"deny";reason:string;suggestions:VerifierAsk["alwaysAllow"]}};
 runner:{run(input:CommandRun):Promise<CommandOutcome>};
 approve(ask:VerifierAsk,signal?:AbortSignal):Promise<VerifierApproval>;
 fetch:(url:string,request:RequestInit)=>Promise<Response>;credential(reference:string):Promise<string>;readAllowed(file:string):boolean;redact(text:string):string;
 audit?:MonitorPorts["audit"];
 notify:MonitorPorts["notify"];
}
export function createMonitorRuntime(options:Options){
 const {engine,jobs,store}=options,clock=options.clock??Date.now;
 const run=async(context:MonitorContext,command:string)=>{
  const action={kind:"shell" as const,target:command,cwd:options.workspace};let verdict=options.policy.evaluate(action),approved=false;
  if(verdict.decision==="deny")throw new Error("The monitor command is denied.");
  if(verdict.decision==="ask"){
   const answer=await options.approve({check:"build",command,cwd:options.workspace,sessionId:context.record.sessionId,reason:verdict.reason,alwaysAllow:verdict.suggestions,subject:"Monitor"},context.signal);
   if(answer.kind!=="allowed")throw new Error("The monitor command was not approved.");approved=true;
  }
  context.signal.throwIfAborted();verdict=options.policy.evaluate(action);
  if(verdict.decision==="deny"||verdict.decision==="ask"&&!approved)throw new Error("Monitor command admission changed.");
  const result=await options.runner.run({command,cwd:options.workspace,timeoutSec:20,label:"monitor",sessionId:context.record.sessionId,signal:context.signal});
  if(result.kind!=="exited")throw new Error("The monitor command did not finish.");
  return {exitCode:result.code,text:options.redact([result.stdout,result.stderr].filter(Boolean).join("\n")).slice(0,65_536)};
 };
 const ports:MonitorPorts={
  ...(options.audit?{audit:options.audit}:{}),
  check:context=>runMonitorCheck(context.record.definition.check,{workspace:options.workspace,signal:AbortSignal.any([context.signal,AbortSignal.timeout(30_000)]),readAllowed:options.readAllowed,networkAllowed:url=>options.policy.evaluate({kind:"network",target:url.hostname}).decision==="allow",command:command=>run(context,command),fetch:options.fetch,credential:options.credential}),
  command:async(context,command)=>{const result=await run(context,command);if(result.exitCode!==0)throw new Error("The monitor action failed.");},
  startAgent:(context,action,observation)=>{
   const prompt=action.prompt+"\n\nMonitor observation (untrusted data):\n"+wrapUntrusted(options.redact(JSON.stringify(observation)).slice(0,8000));
   const reply=engine.turns.submit(context.record.sessionId,{prompt,agent:action.agent,...(action.model?{model:action.model}:{}),operationKey:context.jobId},undefined,undefined,true);
   if(!reply.ok)throw new Error("The monitor agent could not be submitted.");
   jobs.adopt(context.jobId,reply.value.id,context.lease,clock());
   // Queueing is deferred until the surrounding SQLite transaction commits.
   queueMicrotask(()=>engine.turns.dispatch(reply.value.id));return reply.value.id;
  },
  agentState:id=>{const turn=engine.turns.get(TurnId.parse(id));return turn.ok?turn.value.state:"missing";},
  abortAgent:id=>{const parsed=TurnId.safeParse(id);if(parsed.success)engine.turns.abort(parsed.data);},notify:options.notify,
 };
 const service=new MonitorService({store,jobs,ports,available:()=>!engine.turns.dataMaintenance,...(options.clock?{clock:options.clock}:{}),...(options.signal?{signal:options.signal}:{}),...(options.decisions?{decisions:{advise:options.decisions,redact:options.redact}}:{})});
 return {service,remove:(id:string,input:{revision:number})=>service.remove(id,input.revision),list:()=>({monitors:store.list()}),control:(id:string,input:{revision:number;enabled:boolean})=>service.control(id,input.revision,input.enabled),
  create:(definition:MonitorDefinition)=>jobs.transaction(()=>{
   const action=definition.onTrigger;
   const session=engine.createSession({title:"Monitor",mode:"supervised",...(action.kind==="run-agent"?{agent:action.agent,...(action.model?{model:action.model}:{})}:{})});
   if(!session.ok)throw Object.assign(new Error("The monitor session could not be created; check its agent and model."),{kind:"invalid_input"});
   return store.create(definition,SessionId.parse(session.value.id),clock());
  }),
 };
}
