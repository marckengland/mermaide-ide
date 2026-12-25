import { execFile,execFileSync } from 'node:child_process';
import { existsSync,mkdirSync,readFileSync,rmSync,writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { GitWorkflowPlan,Session,createClient } from '@mermaide/protocol';
import { requestAttachCredentials } from '../../core/packages/cli/src/attach-broker.ts';
import { readRunFile,runFilePath,workspaceHash } from '../../core/packages/cli/src/runfile.ts';
const execute=promisify(execFile);
/** This authored temporary fixture never commits, pushes, logs in, or opens a real PR. */
export async function verifyGitWorkflow({workbench,workspace,dataDir,check,waitFor,runCommand,mouseClick,modelCalls}){
 const before=modelCalls(),id='git-workflow-smoke',directory=join(workspace,'.mermaide','specs',id),stateFile=join(directory,'spec.json');
 mkdirSync(directory,{recursive:true});
 const state=JSON.stringify({version:1,workflow:'requirements-first',phase:'executing',approvals:{requirements:null,design:null,tasks:null},git:{branchPerSpec:false,commitPerTask:false,baseBranch:'main'}});
 writeFileSync(stateFile,state);writeFileSync(join(directory,'requirements.md'),'# Requirements\n### Requirement 1: Fixture\n#### Acceptance Criteria\n1. THE Fixture SHALL preserve its source.\n');writeFileSync(join(directory,'design.md'),'# Design\n## Fixture (R1.1)\nRead-only preview.\n');writeFileSync(join(directory,'tasks.md'),'- [ ] 1. Preserve source\n  - _Requirements: 1.1_\n');
 const run=readRunFile(runFilePath(dataDir,workspaceHash(workspace)));if(!run)throw Error('Git workflow smoke has no owning Core.');
 const attached=await requestAttachCredentials({dataDir,run}),client=createClient({baseUrl:`http://127.0.0.1:${attached.run.port}`,token:attached.token});
 const call=async(route,request={})=>{const result=await client.call(route,request);if(!result.ok)throw Error(result.error.message);return result.value;};
 const git=(...args)=>execFileSync('git',['-C',workspace,...args],{encoding:'utf8',env:{...process.env,GIT_CONFIG_GLOBAL:process.platform==='win32'?'NUL':'/dev/null',GIT_CONFIG_NOSYSTEM:'1'}}),head=git('rev-parse','HEAD'),index=git('ls-files','--stage','-z');
 const choose=async(label,filter=false)=>{
  if(filter){if(!await waitFor(()=>workbench.evaluate("Boolean(document.activeElement?.matches('.quick-input-widget input'))"),10000))throw Error('Git workflow picker is not focused.');await workbench.call('Input.insertText',{text:label});}
  const row=`(() => {const root=document.querySelector('.quick-input-widget');if(!root||root.offsetParent===null)return null;const rows=[...root.querySelectorAll('.monaco-list-row')].filter(row=>row.textContent.includes(${JSON.stringify(label)}));return rows.length===1?rows[0]:null;})()`;
  if(!await waitFor(()=>workbench.evaluate(`Boolean(${row})`),15000)||!await mouseClick(workbench,row))throw Error('Git workflow choice unavailable: '+label);
 };
 let installed=false,session;
 try{
  await runCommand(workbench,'Mermaide: Git Workflow');await choose(id,true);await choose('Configure branch-per-spec commits');await choose('Disable automated Git workflow');
  if(!await waitFor(()=>workbench.evaluate("Boolean(document.activeElement?.matches('.quick-input-widget input')&&document.querySelector('.quick-input-widget')?.textContent.includes('Base branch'))"),10000))throw Error('Git base branch input missing.');
  for(const type of ['keyDown','keyUp'])await workbench.call('Input.dispatchKeyEvent',{type,key:'Enter',code:'Enter',windowsVirtualKeyCode:13});
  if(!await waitFor(()=>workbench.evaluate("document.body.textContent.includes('Apply the displayed Git workflow action?')"),15000))throw Error('Git workflow review dialog missing.');
  check(Boolean(await workbench.evaluate("[...document.querySelectorAll('.monaco-editor .view-lines')].some(node=>node.textContent.replaceAll('\\u00a0',' ').includes('branchPerSpec'))")),'packaged Git workflow opens the full read-only settings preview before confirmation');
  const cancel="[...document.querySelectorAll('.monaco-dialog-box .monaco-button,.dialog-box .monaco-button')].find(node=>node.textContent.trim()==='Cancel')";
  if(!await mouseClick(workbench,cancel))throw Error('Git workflow review Cancel missing.');
  check(readFileSync(stateFile,'utf8')===state&&git('rev-parse','HEAD')===head&&git('ls-files','--stage','-z')===index,'cancelling packaged Git workflow preserves spec settings, HEAD and index');
  session=Session.parse(await call('createSession',{body:{title:'Packaged Git hook attachment',mode:'supervised'}}));
  const apply=async action=>{const plan=GitWorkflowPlan.parse(await call('planGitWorkflow',{body:{action,spec:{id,root:'.mermaide/specs'},sessionId:session.id}}));return call('applyGitWorkflow',{body:{id:plan.id,approvalHash:plan.approvalHash,reviewed:true}});};
  if(process.platform==='win32'){
   const files=['pre-commit','post-commit'].map(name=>join(workspace,'.git','hooks',name)),original=files.map(file=>existsSync(file)?readFileSync(file):null);
   let refused=false;try{await apply('install-hooks');}catch(error){refused=error instanceof Error&&error.message.includes('Git hooks are disabled on Windows');}
   check(refused,'packaged Windows rejects Git hook installation after enabling private attachment');
   check(files.every((file,index)=>original[index]===null?!existsSync(file):existsSync(file)&&readFileSync(file).equals(original[index]))&&git('rev-parse','HEAD')===head&&git('ls-files','--stage','-z')===index,'Windows hook refusal preserves existing hooks, HEAD and index');
   check(modelCalls()===before,'Git preview, cancellation and Windows hook refusal make zero provider calls');return;
  }
  await apply('install-hooks');installed=true;
  await execute(join(workspace,'.git','hooks','pre-commit'),[],{cwd:workspace,timeout:15000,env:{...process.env,MERMAIDE_TEST:'1',MERMAIDE_KEYCHAIN:'memory'}});
  await execute(join(workspace,'.git','hooks','post-commit'),[],{cwd:workspace,timeout:15000,env:{...process.env,MERMAIDE_TEST:'1',MERMAIDE_KEYCHAIN:'memory'}});
  await apply('remove-hooks');installed=false;
  check(git('rev-parse','HEAD')===head&&git('ls-files','--stage','-z')===index,'packaged Git shims privately attach to the same Core and restore without a commit');
  check(modelCalls()===before,'Git preview, cancellation and hook attachment make zero provider calls');
 }finally{
  if(installed&&session){const plan=GitWorkflowPlan.parse(await call('planGitWorkflow',{body:{action:'remove-hooks',spec:{id,root:'.mermaide/specs'},sessionId:session.id}}));await call('applyGitWorkflow',{body:{id:plan.id,approvalHash:plan.approvalHash,reviewed:true}});}
  rmSync(directory,{recursive:true,force:true});
 }
}
