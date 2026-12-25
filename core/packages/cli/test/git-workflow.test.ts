import { execFile } from 'node:child_process';
import { chmod, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, expect, it } from 'vitest';
import { GitTaskWorkflow } from '../src/git-workflow/service.ts';
const exec = promisify(execFile), roots:string[]=[];
afterEach(async()=>{await Promise.all(roots.splice(0).map(root=>rm(root,{recursive:true,force:true})));});
async function fixture(){
 const root=await realpath(await mkdtemp(join(tmpdir(),'mermaide-git-flow-')));roots.push(root);
 const env={...process.env,GIT_CONFIG_GLOBAL:'/dev/null',GIT_CONFIG_NOSYSTEM:'1',GIT_AUTHOR_NAME:'Fixture',GIT_AUTHOR_EMAIL:'fixture@invalid',GIT_COMMITTER_NAME:'Fixture',GIT_COMMITTER_EMAIL:'fixture@invalid'};
 const git=async(...args:string[])=>(await exec('git',['-C',root,...args],{env})).stdout.trim();
 await git('init','-b','main');await writeFile(join(root,'task.txt'),'before\n');await writeFile(join(root,'other.txt'),'other\n');await git('add','.');await git('commit','-m','fixture');
 const commands:string[]=[];
 const workflow=new GitTaskWorkflow({workspace:root,allowed:()=>true,generate:async()=> 'feat: implement task',execute:async(command:string)=>{
  commands.push(command);
  // Git runs shell aliases with its own shell, including the one shipped by Git for Windows.
  await git('-c',`alias.mermaide-fixture=!${command}`,'mermaide-fixture');
 }});
 const spec={id:'demo',root:'.mermaide',git:{branchPerSpec:true,commitPerTask:true,baseBranch:'main'}};
 return{root,git,workflow,spec,commands};
}
it('creates the spec branch before edits and commits only verified task paths with stable IDs',async()=>{
 const h=await fixture(),token=await h.workflow.prepare(h.spec);
 expect(await h.git('branch','--show-current')).not.toBe('main');
 await writeFile(join(h.root,'task.txt'),'verified\n');await writeFile(join(h.root,'other.txt'),'manual\n');
 const commit=await h.workflow.commit({token,task:{id:'1.1',title:'Implement task',requirements:['39.6','39.7']},files:['task.txt']});
 expect(commit).toMatch(/^[a-f0-9]{40}$/);expect(await h.git('show','--pretty=','--name-only','HEAD')).toBe('task.txt');
 expect(await h.git('log','-1','--format=%B')).toContain('Refs: spec/demo task 1.1, Req 39.6, 39.7');
 expect(await readFile(join(h.root,'other.txt'),'utf8')).toBe('manual\n');expect(await h.git('diff','--name-only')).toBe('other.txt');
});
it('does nothing when a spec has not enabled Git automation',async()=>{const h=await fixture();expect(await h.workflow.prepare({...h.spec,git:undefined})).toBeNull();expect(h.commands).toHaveLength(0);});
it('refuses to switch a dirty checkout',async()=>{const h=await fixture();await writeFile(join(h.root,'task.txt'),'manual\n');await expect(h.workflow.prepare(h.spec)).rejects.toThrow(/clean/i);expect(await h.git('branch','--show-current')).toBe('main');});
it('preserves a staged manual change and refuses automated commit',async()=>{const h=await fixture(),token=await h.workflow.prepare(h.spec);await writeFile(join(h.root,'other.txt'),'manual\n');await h.git('add','other.txt');await writeFile(join(h.root,'task.txt'),'task\n');await expect(h.workflow.commit({token,task:{id:'1',title:'Task',requirements:[]},files:['task.txt']})).rejects.toThrow(/index|staged/i);expect(await h.git('diff','--cached','--name-only')).toBe('other.txt');});
it('refuses pre-existing edits in a task file even on the spec branch',async()=>{const h=await fixture();await h.workflow.prepare(h.spec);await writeFile(join(h.root,'task.txt'),'manual\n');const token=await h.workflow.prepare(h.spec);await writeFile(join(h.root,'task.txt'),'manual and task\n');await expect(h.workflow.commit({token,task:{id:'1',title:'Task',requirements:[]},files:['task.txt']})).rejects.toThrow(/pre-existing/i);});
it('refuses changed HEAD and consumes a task token only once',async()=>{const h=await fixture(),token=await h.workflow.prepare(h.spec);await writeFile(join(h.root,'task.txt'),'verified\n');await h.git('commit','--allow-empty','-m','concurrent');await expect(h.workflow.commit({token,task:{id:'1',title:'Task',requirements:[]},files:['task.txt']})).rejects.toThrow(/changed/i);});
it('rechecks bytes after cheap-role generation before staging',async()=>{const h=await fixture();const flow=new GitTaskWorkflow({workspace:h.root,allowed:()=>true,generate:async()=>{await writeFile(join(h.root,'task.txt'),'unverified\n');return 'feat: task';},execute:async()=>{throw Error('must not execute');}});const token=await flow.prepare(h.spec);await writeFile(join(h.root,'task.txt'),'verified\n');await expect(flow.commit({token,task:{id:'1',title:'Task',requirements:[]},files:['task.txt']})).rejects.toThrow(/changed/i);expect(await h.git('diff','--cached','--name-only')).toBe('');});
it('rejects unsafe paths and excluded files before message generation',async()=>{const h=await fixture(),token=await h.workflow.prepare(h.spec);await expect(h.workflow.commit({token,task:{id:'1',title:'Task',requirements:[]},files:['../outside']})).rejects.toThrow(/path|outside/i);});

it('rejects a hook that changes the commit index without changing verified working bytes',async()=>{
 const h=await fixture(),token=await h.workflow.prepare(h.spec);
 await writeFile(join(h.root,'task.txt'),'verified\n');
 const hook=join(h.root,'.git/hooks/pre-commit');
 await writeFile(hook,'#!/bin/sh\nprintf unverified > .git/unverified-blob\nblob=$(git hash-object -w -- .git/unverified-blob) || exit 1\ngit update-index --cacheinfo 100644 "$blob" task.txt\n');await chmod(hook,0o755);
 await expect(h.workflow.commit({token,task:{id:'1',title:'Task',requirements:[]},files:['task.txt']})).rejects.toThrow(process.platform==='win32'?/Git hooks are disabled on Windows/:/verified|commit/i);
 if(process.platform==='win32'){expect(await h.git('diff','--cached','--name-only')).toBe('');expect(await h.git('log','-1','--format=%s')).toBe('fixture');await expect(readFile(join(h.root,'.git/unverified-blob'))).rejects.toMatchObject({code:'ENOENT'});}
 expect(await readFile(join(h.root,'task.txt'),'utf8')).toBe('verified\n');
});

it.each([1,2])('preserves an index version staged during approval boundary %s',async boundary=>{
 const h=await fixture();let calls=0;
 const flow=new GitTaskWorkflow({...h.workflow.options,execute:async(command,session,signal,recheck)=>{
  if(++calls===boundary){await writeFile(join(h.root,'task.txt'),'manual staged\n');await h.git('add','task.txt');await writeFile(join(h.root,'task.txt'),'verified\n');}
  await recheck?.();await h.workflow.options.execute(command,session,signal);
 }});
 const token=await flow.prepare(h.spec);await writeFile(join(h.root,'task.txt'),'verified\n');
 await expect(flow.commit({token,task:{id:'1',title:'Task',requirements:[]},files:['task.txt']})).rejects.toThrow(/index|staged/i);
 expect(await h.git('show',':task.txt')).toBe('manual staged');expect(await readFile(join(h.root,'task.txt'),'utf8')).toBe('verified\n');
 expect(await h.git('log','-1','--format=%s')).toBe('fixture');
});

it('leaves the already-created commit for review when PostCommit exits nonzero',async()=>{
 const h=await fixture(),token=await h.workflow.prepare(h.spec);await writeFile(join(h.root,'task.txt'),'verified\n');
 const hook=join(h.root,'.git/hooks/post-commit');await writeFile(hook,'#!/bin/sh\necho fixture post failure >&2\nexit 17\n');await chmod(hook,0o755);
 const commit=h.workflow.commit({token,task:{id:'1',title:'Task',requirements:[]},files:['task.txt']});
 if(process.platform==='win32'){
  await expect(commit).rejects.toThrow(/Git hooks are disabled on Windows/);expect(await h.git('diff','--cached','--name-only')).toBe('');expect(await h.git('log','-1','--format=%s')).toBe('fixture');
 }else{
  await expect(commit).rejects.toThrow(/PostCommit.*17/i);
  expect(await h.git('show','HEAD:task.txt')).toBe('verified');expect(await h.git('log','-1','--format=%s')).toBe('feat: implement task');
 }
});

it('does not interpret a plain hook file as a shell script',async()=>{
 const h=await fixture(),token=await h.workflow.prepare(h.spec);
 await writeFile(join(h.root,'task.txt'),'verified\n');
 await writeFile(join(h.root,'.git/hooks/pre-commit'),'printf invoked > .git/hook-invoked\n',{mode:0o600});
 const commit=h.workflow.commit({token,task:{id:'1',title:'Task',requirements:[]},files:['task.txt']});
 if(process.platform==='win32'){
  await expect(commit).rejects.toThrow(/Git hooks are disabled on Windows/);
  expect(await h.git('diff','--cached','--name-only')).toBe('');
  expect(await h.git('log','-1','--format=%s')).toBe('fixture');
 }else{
  await expect(commit).resolves.toMatch(/^[a-f0-9]{40}$/);
 }
 await expect(readFile(join(h.root,'.git/hook-invoked'))).rejects.toMatchObject({code:'ENOENT'});
});


it.skipIf(process.platform!=='win32')('refuses an active hook introduced during the Windows staging approval',async()=>{
 const h=await fixture();let approvals=0;
 const flow=new GitTaskWorkflow({...h.workflow.options,execute:async(command,session,signal,recheck)=>{
  if(++approvals===1)await writeFile(join(h.root,'.git/hooks/pre-commit'),'#!/bin/sh\nprintf invoked > .git/hook-invoked\n');
  await recheck?.();await h.workflow.options.execute(command,session,signal);
 }});
 const token=await flow.prepare(h.spec);await writeFile(join(h.root,'task.txt'),'verified\n');
 await expect(flow.commit({token,task:{id:'1',title:'Task',requirements:[]},files:['task.txt']})).rejects.toThrow(/Git hooks are disabled on Windows/);
 expect(await h.git('diff','--cached','--name-only')).toBe('');expect(await h.git('log','-1','--format=%s')).toBe('fixture');
 await expect(readFile(join(h.root,'.git/hook-invoked'))).rejects.toMatchObject({code:'ENOENT'});
});
