import { join } from "node:path";
import { CodeReviewCoordinator, DECISION_STEP, reviewHash, type Engine, type ModelRequest, type ReviewCoordinatorOptions } from "@mermaide/engine";
import type { CodeReviewRun, CodeReviewTarget, PutCodeReviewSettings, StartCodeReview } from "@mermaide/protocol";
import type { CodeReviewStore, TurnStore } from "@mermaide/storage";
import type { Snapshot } from "@mermaide/snapshot";
import { captureGitReview, sourceDigest } from "./source-git.ts";
import { captureSessionReview, readReviewBytes } from "./source-session.ts";

export interface CodeReviewRuntimeOptions {
 readonly workspace:string; readonly workspaceHash:string; readonly engine:Engine; readonly turns:TurnStore;
 readonly store:CodeReviewStore; readonly snapshot?:Snapshot; readonly allowed:(absolute:string)=>boolean;
 readonly redact:(text:string)=>string;
 readonly decisions?:ReviewCoordinatorOptions["decisions"];
 readonly profile:ReviewCoordinatorOptions["profile"];
 readonly event?:(run:CodeReviewRun)=>void;
}
export function createCodeReviewRuntime(options:CodeReviewRuntimeOptions) {
 const {engine,store}=options;
 let workerSequence=0;
 const guards=new Map<string,{run:CodeReviewRun;model:string;signal:AbortSignal}>();
 const profile=async(signal:AbortSignal)=>{
  const value=await options.profile(signal);
  signal.throwIfAborted();
  const settings=store.settings();
  return {models:value.models,identity:reviewHash({identity:value.identity,settings}),...(value.isCurrent?{
   isCurrent:()=>value.isCurrent?.()===true&&store.settings().revision===settings.revision,
  }:{})};
 };
 const capture=async(target:CodeReviewTarget,signal:AbortSignal)=>target.kind==="session"
  ? captureSessionReview({...options,snapshot:options.snapshot,target,signal})
  : captureGitReview({...options,target,signal}).then(value=>({...value,authors:target.authorModels,unknownAuthors:target.authorModels.length===0}));
 const current=async(run:CodeReviewRun,signal:AbortSignal)=>{
  try {
   if((await capture(run.target,signal)).sourceHash!==run.sourceHash)return false;
   for(const finding of run.findings)for(const evidence of finding.evidenceHashes){
    if(run.files.some(file=>file.path===evidence.path))continue;
    if(evidence.side!=="after"||sourceDigest(await readReviewBytes(options.workspace,evidence.path,options.allowed))!==evidence.hash)return false;
   }
   return true;
  }catch{return false;}
 };
 store.recover();
 const coordinator=new CodeReviewCoordinator({store,profile,current,redact:options.redact,...(options.decisions?{decisions:options.decisions}:{}),...(options.event?{event:options.event}:{}),
  capture:async(target,signal)=>{
   const source=await capture(target,signal);
   let sessionId;
   if(target.kind==="session")sessionId=target.sessionId;
   else {const result=engine.createSession({title:"Code review source",agent:"review",mode:"supervised"});if(!result.ok)throw new Error(result.error.message);sessionId=result.value.id;}
   return {...source,authors:source.authors,sessionId,graph:"unavailable"};
  },
  worker:(input,signal)=>{
   const parent={sessionId:input.run.sessionId,toolCallId:`code-review:${reviewHash({run:input.run.id,group:input.group.id,agent:input.agent,model:input.model,sequence:++workerSequence})}`};
   const started=engine.start({parent,agent:input.agent,model:input.model,title:`${input.agent}: ${input.group.files[0]?.path??"changes"}`,prompt:input.prompt});
   if(!started.ok)throw new Error(started.error.message);
   const {sessionId,turnId}=started.value,abort=()=>engine.abort(turnId);
   guards.set(turnId,{run:input.run,model:input.model,signal});signal.addEventListener("abort",abort,{once:true});if(signal.aborted)abort();
   const result=(async()=>{try{const ended=await engine.whenEnded(turnId,signal);if(ended?.state!=="completed")throw new Error("Review worker did not complete.");return engine.finalText(turnId);}finally{signal.removeEventListener("abort",abort);guards.delete(turnId);}})();
   return {worker:{sessionId,turnId,model:input.model,agent:input.agent},result};
  },
  readEvidence:async(path,side,run,signal)=>{
   signal.throwIfAborted();if(!options.allowed(join(options.workspace,path)))return undefined;
   const file=run.files.find(file=>file.path===path);
   if(file){const content=store.source(run.id,path,side),hash=side==="before"?file.beforeHash:file.afterHash;return content===undefined||hash===null?undefined:{content,hash};}
   if(side!=="after"||run.target.kind!=="session")return undefined;
   try{const bytes=await readReviewBytes(options.workspace,path,options.allowed);if(!bytes)return undefined;const raw=bytes.toString("utf8"),content=options.redact(raw);if(content.split("\n").length!==raw.split("\n").length)return undefined;return {content,hash:sourceDigest(bytes)!};}catch{return undefined;}
  },
 });
 return {
  workspaceHash:options.workspaceHash,
  get busy(){return coordinator.busy;},
  start:(input:StartCodeReview)=>coordinator.start(input),get:(id:string)=>coordinator.get(id),list:(session?:CodeReviewRun["sessionId"])=>coordinator.list(session),
  wait:(id:string,signal?:AbortSignal)=>coordinator.wait(id,signal),cancelOperation:(id:string,key:string)=>coordinator.cancelOperation(id,key),stop:(id:string,revision:number)=>coordinator.stop(id,revision),close:()=>coordinator.close(),
  settings:()=>store.settings(),configure:(input:PutCodeReviewSettings)=>{const settings=store.configure(input);coordinator.cancel();return settings;},
  source:async(id:string,path:string,side:"before"|"after")=>{const run=await coordinator.get(id);if(!run||run.state==="stale"||!options.allowed(join(options.workspace,path)))throw new Error("Review source is unavailable or stale.");const content=store.source(id,path,side);if(content===undefined)throw new Error("No such captured source.");return {path,side,content,sourceHash:run.sourceHash};},
  validate:async(request:ModelRequest,signal:AbortSignal)=>{
   // Triage uses the real completed worker turn for attribution, with its own scope and no tools.
   if(request.step===DECISION_STEP&&await coordinator.validateTriage(request,signal)){
    if(!engine.parentOf(request.sessionId)?.toolCallId.startsWith("code-review:"))throw new Error("Review triage worker is no longer available.");
    return;
   }
   const parent=engine.parentOf(request.sessionId);if(!parent?.toolCallId.startsWith("code-review:"))return;
   const guard=guards.get(request.turnId);if(!guard||guard.model!==request.model||guard.signal.aborted)throw new Error("Review worker identity is no longer active.");
   if((await profile(signal)).identity!==guard.run.configurationHash||!await current(guard.run,signal))throw new Error("Review source or configuration changed before dispatch.");signal.throwIfAborted();
  },
 };
}
export type CodeReviewRuntime=ReturnType<typeof createCodeReviewRuntime>;
