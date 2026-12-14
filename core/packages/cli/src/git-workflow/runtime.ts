import path from 'node:path';
import type { PlanGitWorkflow,TaskReceipt,RunGitHook,SessionId } from '@mermaide/protocol';
import type { SpecEngine,TaskRunner } from '@mermaide/specs';
import { updateSpecState } from '@mermaide/specs';
import type { TelemetryStore } from '@mermaide/telemetry';
import { GitTaskWorkflow,type GitWorkflowOptions } from './service.ts';
import { GitPublication,prBody,type PublicationOptions } from './publish.ts';
import { createGitHookInstaller } from './hooks.ts';
export function createGitWorkflowRuntime(input:{workspace:string;workspaceHash:string;dataDir:string;entry:string;specs:SpecEngine;tasks:()=>TaskRunner;telemetry:TelemetryStore;allowed:GitWorkflowOptions['allowed'];generate:GitWorkflowOptions['generate'];execute:PublicationOptions['execute'];session:(id:SessionId)=>boolean;hook:(input:RunGitHook)=>Promise<{allowed:boolean;message:string}>;redact:(text:string)=>string;}){
 let active=false;
 const locate=(ref:PlanGitWorkflow['spec'])=>{const result=input.specs.locate(ref);if(!result.ok)throw Error(result.error.message);return result.value;};
 const taskWorkflow=new GitTaskWorkflow({workspace:input.workspace,allowed:input.allowed,generate:input.generate,execute:async(command,sessionId,signal,recheck)=>{if(!sessionId)throw Error('Task Git commands require their owning session.');return input.execute(command,sessionId,signal,false,recheck);}});
 const publication=new GitPublication({workspace:input.workspace,allowed:input.allowed,
  spec:async ref=>{const spec=locate(ref);return {...ref,git:spec.state.git};},
  configure:async(ref,settings)=>{if(input.tasks().busy)throw Error('Stop task runs before changing Git settings.');const spec=locate(ref);if(spec.readOnly)throw Error('Spec settings are read-only.');if(!(await input.allowed(path.join(spec.dir,'spec.json'))))throw Error('Spec settings are excluded.');const result=updateSpecState({file:path.join(spec.dir,'spec.json'),update:state=>({...state,git:settings})});if(!result.ok)throw Error(result.message);},
  body:async ref=>{
   const receipts=input.tasks().receipts(ref);if(!receipts.ok)throw Error(receipts.error.message);
   const latest=new Map<string,TaskReceipt>();for(const receipt of receipts.value)latest.set(receipt.task,receipt);
   const passed=[...latest.values()].filter(receipt=>receipt.outcome==='passed');
   const spec=locate(ref),base=spec.state.git?.baseBranch;
   let baseRef:string;
   if(base){if(!/^[A-Za-z0-9][A-Za-z0-9/._-]{0,199}$/.test(base)||base.includes('..'))throw Error('Invalid PR base branch.');baseRef='refs/heads/'+base;}
   else baseRef=await taskWorkflow.git.read('symbolic-ref','--quiet','refs/remotes/origin/HEAD');
   const messages=await taskWorkflow.git.read('log','--format=%B','--max-count=500',baseRef+'..HEAD','--');
   const requirements=messages.split('\n').filter(line=>line.startsWith(`Refs: spec/${ref.id} task `)).flatMap(line=>line.split(', Req ')[1]?.split(', ').filter(id=>/^\d+(?:\.\d+)*$/.test(id))??[]);
   let cost:{knownUsd:number;incomplete:boolean;calls:number}|null=null;
   try{const rollup=input.telemetry.rollup({group:'spec',specId:`${ref.root}/${ref.id}`,workspaceHash:input.workspaceHash,limit:100});const rows=rollup.rows;if(rows.length)cost={knownUsd:rows.reduce((sum,row)=>sum+row.costUsd.total,0),calls:rows.reduce((sum,row)=>sum+row.calls,0),incomplete:rollup.truncated||rows.some(row=>row.incompleteCalls>0||row.unpricedCalls>0)};}catch{/* no fabricated cost */}
   return input.redact(prBody({spec:`${ref.root}/${ref.id}`,summary:passed.length?passed.map(receipt=>`- Task ${receipt.task}: ${receipt.title}`).join('\n'):'No passing task receipts are recorded.',requirements:[...new Set(requirements)],checks:passed.flatMap(receipt=>(receipt.attemptResults.at(-1)?.checks??[]).map(check=>({command:check.command,status:check.status}))),cost}));
  },execute:input.execute,hooks:createGitHookInstaller({workspace:input.workspace,dataDir:input.dataDir,entry:input.entry,executable:process.execPath,allowed:input.allowed})});
 return {workspaceHash:input.workspaceHash,get busy(){return active;},tasks:taskWorkflow,plan:async(request:PlanGitWorkflow)=>{if(!input.session(request.sessionId))throw Error('The Git workflow session is unavailable.');return publication.plan(request);},apply:async(request:Parameters<GitPublication['apply']>[0])=>{if(active||input.tasks().busy)throw Error('A Git action or spec task is already running.');active=true;try{return await publication.apply(request);}finally{active=false;}},hook:input.hook};
}
