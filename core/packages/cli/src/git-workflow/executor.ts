import { execFile } from 'node:child_process';
import { realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import type { PolicyAction,PolicyVerdict } from '@mermaide/policy';
import type { VerifierAsk,VerifierApproval,VerifierRunOutcome } from '@mermaide/specs';
export function gitEnvironment(base:Readonly<Record<string,string|undefined>>=process.env){return Object.fromEntries(Object.entries(base).filter(([name,value])=>value!==undefined&&!/^GIT_/i.test(name))) as Record<string,string>;}

export async function windowsPublicationShell(workspace:string,env:Readonly<Record<string,string>>):Promise<string>{
 try {
  const {stdout}=await promisify(execFile)('git.exe',['--exec-path'],{cwd:path.parse(workspace).root,env,encoding:'utf8',timeout:5000,windowsHide:true});
  const execPath=stdout.trim();
  if(!path.isAbsolute(execPath)||!/^git-core$/i.test(path.basename(execPath)))throw Error('Invalid Git installation path.');
  // The native Bash preserves the configured PATH. The bin wrapper prepends Git directories.
  const shell=await realpath(path.resolve(execPath,'../../..','usr','bin','bash.exe'));
  if(!(await stat(shell)).isFile())throw Error('Invalid Bash executable.');
  return shell;
 } catch {
  throw Error('Git publication on Windows requires Git for Windows with Bash on the installed Git path.');
 }
}

/** Approval is single-use; policy and exact state are read again after the user answers. */
export function gitExecutor(options:{workspace:string;redact:(text:string)=>string;policy:{evaluate(action:PolicyAction):PolicyVerdict};approve:(ask:VerifierAsk,signal?:AbortSignal)=>Promise<VerifierApproval>;run:(input:{command:string;cwd:string;sessionId:string;signal?:AbortSignal;hosts:readonly string[]})=>Promise<VerifierRunOutcome>;}){
 const failure=(message:string)=>Error(options.redact(message));
 return async(command:string,sessionId:string,signal?:AbortSignal,alwaysAsk=false,recheck?:()=>Promise<void>,hosts:readonly string[]=[])=>{
  const action={kind:'shell' as const,target:command,cwd:options.workspace};signal?.throwIfAborted();let verdict=options.policy.evaluate(action),approved=false;
  if(verdict.decision==='deny')throw failure(verdict.reason);
  if(alwaysAsk||verdict.decision==='ask'){
   const answer=await options.approve({check:'build',command,cwd:options.workspace,sessionId,reason:alwaysAsk?'Every remote push requires your explicit approval.':verdict.reason,alwaysAllow:alwaysAsk?[]:verdict.suggestions,subject:'Git workflow'},signal);
   if(answer.kind!=='allowed')throw failure(answer.kind==='refused'?answer.reason:'Git workflow stopped before approval.');approved=true;
  }
  signal?.throwIfAborted();verdict=options.policy.evaluate(action);if(verdict.decision==='deny')throw failure(verdict.reason);if(verdict.decision==='ask'&&!approved)throw failure('Git permission policy changed; review the action again.');await recheck?.();
  const result=await options.run({command,cwd:options.workspace,sessionId,hosts,...(signal?{signal}:{})});
  if(result.kind!=='exited'||result.code!==0)throw failure(result.kind==='exited'?`Git workflow command exited ${result.code}. ${result.stderr.slice(-2000)}`:result.kind==='failed'?result.message:`Git workflow command ${result.kind}.`);
  const output=hosts.length>0?result.stdout:[result.stdout,result.stderr].filter(Boolean).join('\n');
  return options.redact(output).slice(0,8000);
 };
}
