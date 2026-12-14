import { randomUUID } from 'node:crypto';
import { mkdir, writeFile, rm } from 'node:fs/promises';
import path from 'node:path';
import type { PlanGitWorkflow,GitWorkflowPlan,ApplyGitWorkflow,GitWorkflowResult } from '@mermaide/protocol';
import { WorkflowGit,gitCommand,hash,quote } from './git.ts';
import type { GitSpec } from './service.ts';
export interface PublicationOptions {
 workspace:string;allowed:(file:string)=>boolean|Promise<boolean>;
 spec:(ref:PlanGitWorkflow['spec'])=>Promise<GitSpec>;
 configure:(ref:PlanGitWorkflow['spec'],settings:Extract<PlanGitWorkflow,{action:'configure'}>['settings'])=>Promise<void>;
 body:(ref:PlanGitWorkflow['spec'])=>Promise<string>;
 execute:(command:string,sessionId:string,signal?:AbortSignal,alwaysAsk?:boolean,recheck?:()=>Promise<void>,hosts?:readonly string[])=>Promise<string|void>;
 hooks?:{plan(remove:boolean):Promise<{description:string;identity:string;apply:()=>Promise<void>}>};
 clock?:()=>number;
}
interface Saved {request:PlanGitWorkflow;plan:GitWorkflowPlan;identity:string;command:string|null;pushRef?:string;hook?:{description:string;identity:string;apply:()=>Promise<void>};}
const cliPath=(file:string)=>process.platform==='win32'?file.replaceAll('\\','/'):file;
export class GitPublication {
 readonly git:WorkflowGit;readonly options:PublicationOptions;readonly #plans=new Map<string,Saved>();
 constructor(options:PublicationOptions){this.options=options;this.git=new WorkflowGit(options.workspace,options.allowed);}
 async #snapshot(request:PlanGitWorkflow){
  const state=await this.git.state(request.action!=='push'&&request.action!=='pr'),spec=await this.options.spec(request.spec);
  const config=await this.git.read('config','--local','--null','--list');
  let remote='',defaultBranch='',body='';
  if(request.action==='push'||request.action==='pr'){
   remote=await this.git.read('remote','get-url','--push','origin');
   if(!/^https:\/\/[^\s/@:]+(?::[0-9]+)?\/[^\s?#]+$/.test(remote))throw Error('Use a credential-free HTTPS origin URL for sandboxed publication.');
   try{defaultBranch=(await this.git.read('symbolic-ref','--quiet','refs/remotes/origin/HEAD')).replace(/^refs\/remotes\/origin\//,'');}catch{throw Error('The remote default branch is unknown. Set origin/HEAD explicitly before publication.');}
   if(!defaultBranch||defaultBranch.startsWith('refs/')||state.branch===defaultBranch||['main','master'].includes(state.branch))throw Error('Publication from the default branch is forbidden.');
   if(request.action==='pr')body=await this.options.body(request.spec);
  }
  return {state,spec,remote,defaultBranch,body,identity:hash(JSON.stringify({state,spec,config,remote,defaultBranch,body}))};
 }
 async plan(request:PlanGitWorkflow):Promise<GitWorkflowPlan>{
  const now=this.options.clock?.()??Date.now();for(const [id,saved]of this.#plans)if(Date.parse(saved.plan.expiresAt)<=now)this.#plans.delete(id);
  if(this.#plans.size>=50)throw Error('Too many pending Git plans.');
  const snapshot=await this.#snapshot(request),id=randomUUID();let command:string|null=null,description:string,hook:Saved['hook'],pushRef:string|undefined;
  if(request.action==='configure')description=`Spec ${request.spec.root}/${request.spec.id} Git settings:\n${JSON.stringify(request.settings,null,2)}\nEnabling branch-per-spec permits local commits after each verified task. Push and PR creation remain separate approvals.`;
  else if(request.action==='install-hooks'||request.action==='remove-hooks'){
   if(!this.options.hooks)throw Error('Git hook installation is unavailable.');hook=await this.options.hooks.plan(request.action==='remove-hooks');description=hook.description;
  }else if(request.action==='push'){
   const askpass=path.join(this.options.workspace,'.git',`mermaide-pr-${id}`,'askpass.sh'),hostname=new URL(snapshot.remote).hostname,secret=hostname==='github.com'?'GH_TOKEN':hostname==='gitlab.com'?'GITLAB_TOKEN':'MERMAIDE_GIT_TOKEN';
   pushRef=`${snapshot.state.head}:refs/heads/${snapshot.state.branch}`;
   const hooks=process.platform==='win32'?['-c','core.hooksPath=NUL']:[];
   command=`MERMAIDE_GIT_AUTH=$env:${secret} GIT_ASKPASS=${quote(cliPath(askpass))} `+gitCommand([...hooks,'-c','protocol.https.allow=always','push','--porcelain','--no-follow-tags','--',snapshot.remote,pushRef]);
   description=`Push exactly ${snapshot.state.head} from ${snapshot.state.branch} to origin (${snapshot.remote}). Remote default: ${snapshot.defaultBranch}. No force push.\n\n${command}`;
  }else{
   const base=snapshot.spec.git?.baseBranch??snapshot.defaultBranch;
   if(!/^[A-Za-z0-9][A-Za-z0-9/._-]{0,199}$/.test(base)||base.includes('..'))throw Error('Invalid PR base branch.');
   const file=cliPath(path.join(this.options.workspace,'.git',`mermaide-pr-${id}`,'body.md'));
   const args=request.client==='gh'?['gh','pr','create','--repo',snapshot.remote,'--head',snapshot.state.branch,'--base',base,'--title',`Spec ${request.spec.id}`,'--body-file',file]:['glab','mr','create','--repo',snapshot.remote,'--source-branch',snapshot.state.branch,'--target-branch',base,'--title',`Spec ${request.spec.id}`,'--description-file',file,'--push=false','--yes'];
   command=(request.client==='gh'?'GH_TOKEN=$env:GH_TOKEN ':'GITLAB_TOKEN=$env:GITLAB_TOKEN ')+args.map(quote).join(' ');description=`Create ${request.client==='gh'?'pull':'merge'} request for ${snapshot.state.branch} at ${snapshot.state.head}. This command does not push.\n\n${command}\n\n${snapshot.body}`;
  }
  if(Buffer.byteLength(description)>131072)throw Error('The Git plan is too large.');
  const plan={id,approvalHash:hash(JSON.stringify({request,identity:snapshot.identity,hook:hook?.identity,description})),action:request.action,description,expiresAt:new Date(now+600000).toISOString()};
  this.#plans.set(id,{request,plan,identity:snapshot.identity,command,...(hook?{hook}:{}),...(pushRef?{pushRef}:{})});return plan;
 }
 async apply(request:ApplyGitWorkflow,signal?:AbortSignal):Promise<GitWorkflowResult>{
  const saved=this.#plans.get(request.id);if(!saved||Date.parse(saved.plan.expiresAt)<=(this.options.clock?.()??Date.now()))throw Error('Git plan expired or was already used.');
  if(request.approvalHash!==saved.plan.approvalHash||request.reviewed!==true)throw Error('Git approval must match the exact displayed plan.');
  this.#plans.delete(request.id);signal?.throwIfAborted();
  const recheck=async()=>{
   signal?.throwIfAborted();
   if(Date.parse(saved.plan.expiresAt)<=(this.options.clock?.()??Date.now()))throw Error('Git plan expired while awaiting execution.');
   const snapshot=await this.#snapshot(saved.request);
   if(snapshot.identity!==saved.identity)throw Error('Git state, settings or receipt evidence changed. Review a new plan.');
   return snapshot;
  };
  const snapshot=await recheck();
  if(saved.request.action==='configure')await this.options.configure(saved.request.spec,saved.request.settings);
  else if(saved.hook)await saved.hook.apply();
  else if(saved.command){
   const directory=path.join(this.options.workspace,'.git',`mermaide-pr-${saved.plan.id}`);let created=false;
   try{
    await this.git.reader.admit();await mkdir(directory,{mode:0o700});created=true;
    if(saved.request.action==='pr')await writeFile(path.join(directory,'body.md'),snapshot.body,{mode:0o600,flag:'wx'});
    else await writeFile(path.join(directory,'askpass.sh'),'#!/bin/sh\ncase "$1" in *Username*) printf "%s\\n" "x-access-token" ;; *) printf "%s\\n" "$MERMAIDE_GIT_AUTH" ;; esac\n',{mode:0o700,flag:'wx'});
    const {hostname,port}=new URL(snapshot.remote);
    const hosts=saved.request.action==='pr'&&saved.request.client==='gh'&&hostname==='github.com'?['github.com:443','api.github.com:443']:[hostname+':'+(port||'443')];
    const output=await this.options.execute(saved.command,saved.request.sessionId,signal,saved.request.action==='push',async()=>{await recheck();},hosts);
    const confirmed=saved.pushRef
     ? output?.split(/\r?\n/).some(line=>{const [flag,ref]=line.split('\t');return [' ','*','='].includes(flag??'')&&ref===saved.pushRef;})
     : /(?:^|\s)https:\/\/[^\s/@]+\/[^\s?#]+\/(?:pull|-\/merge_requests)\/[1-9]\d*(?=\s|$)/.test(output??'');
    if(!confirmed)throw Error('The publication CLI returned no confirmation. Check the remote before retrying.');
    return {message:('Git workflow action completed.\n'+output).slice(0,8192)};
   }finally{if(created)await rm(directory,{recursive:true});}
  }
  return {message:'Git workflow action completed.'};
 }
}
export function prBody(input:{spec:string;summary:string;requirements:readonly string[];checks:readonly {command:string;status:string}[];cost:{knownUsd:number;incomplete:boolean;calls:number}|null}){
 return `## Summary\n\n${input.summary}\n\n## Requirements\n\n${input.requirements.join(', ')||'No requirement IDs recorded.'}\n\n## Verification\n\nRecorded task verification; re-run checks for later edits.\n${input.checks.map(check=>`- ${check.command}: ${check.status}`).join('\n')||'No verification recorded.'}\n\n## Cost receipt\n\n${input.cost?`${input.cost.incomplete?'At least ':''}$${input.cost.knownUsd.toFixed(6)} USD across ${input.cost.calls} model calls${input.cost.incomplete?' (incomplete usage/pricing).':'.'}`:'Cost unavailable; no amount inferred.'}\n\nSpec: ${input.spec}\n`;
}
