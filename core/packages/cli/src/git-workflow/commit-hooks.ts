import { randomUUID } from 'node:crypto';
import { lstat,mkdir,readdir,realpath,rm,writeFile } from 'node:fs/promises';
import path from 'node:path';
import { readBytes } from '../../../snapshot/src/worktree/files.ts';
import { WorkflowGit,hash,quote } from './git.ts';
const HOOKS=new Set(['applypatch-msg','pre-applypatch','post-applypatch','pre-commit','pre-merge-commit','prepare-commit-msg','commit-msg','post-commit','pre-rebase','post-checkout','post-merge','pre-push','pre-receive','update','post-receive','post-update','reference-transaction','push-to-checkout','pre-auto-gc','post-rewrite','sendemail-validate','fsmonitor-watchman','p4-changelist','p4-prepare-changelist','p4-post-changelist','p4-pre-submit','post-index-change']);
async function hookInventory(git:WorkflowGit){
 const configured=await git.reader.run(['config','--local','--get','core.hooksPath'],undefined,{expectedCodes:[1]}),configuredPath=configured.code===0?configured.stdout.trim():'.git/hooks';
 if(/[\x00-\x1f\x7f]/.test(configuredPath))throw Error('Unsafe Git hooksPath.');
 const directory=path.resolve(git.workspace,configuredPath),relative=path.relative(git.workspace,directory);
 if(relative==='..'||relative.startsWith('..'+path.sep)||path.isAbsolute(relative))throw Error('Automatic task commits require a contained hooksPath.');
 const capture=async()=>{
  const entries:Record<string,{hash:string;executable:boolean}>={};const info=await lstat(directory).catch(error=>{if(error.code==='ENOENT')return null;throw error;});if(!info)return entries;
  if(!info.isDirectory()||info.isSymbolicLink()||await realpath(directory)!==directory||!(await git.allowed(directory)))throw Error('Git hooks are linked, excluded or unsupported.');
  for(const name of await readdir(directory)){
   if(!HOOKS.has(process.platform==='win32'?name.toLowerCase():name))continue;const file=path.join(directory,name),stat=await lstat(file);if(!(await git.allowed(file)))throw Error('A Git hook is excluded.');
   const bytes=await readBytes(file,131072);
   if(process.platform==='win32')throw Error('Git hooks are disabled on Windows until verified hook isolation is available; automatic commit was refused.');
   entries[name]={hash:hash(bytes),executable:!!(stat.mode&0o111)};
  }return entries;
 };
 return {capture,directory};
}

/** Check hook-free commits before staging and again at each reviewed execution boundary. */
export async function windowsCommitHookCheck(git:WorkflowGit){
 if(process.platform!=='win32')return undefined;
 const {capture}=await hookInventory(git);
 return async()=>{await capture();};
}

/** Observe POSIX PostCommit independently: Git ignores that hook's exit status. */
export async function commitHooks(git:WorkflowGit){
 const {capture,directory}=await hookInventory(git),before=await capture(),fingerprint=hash(JSON.stringify(before));
 await git.reader.admit();
 if(process.platform==='win32')return {directory:'NUL',current:async()=>hash(JSON.stringify(await capture()))===fingerprint,result:async()=>0,close:async()=>{}};
 const owned=path.join(git.workspace,'.git','mermaide-commit-'+randomUUID()),receipt=path.join(owned,'post-result');
 await mkdir(owned,{mode:0o700});
 try{
  const hookPath=(name:string)=>quote(path.join(directory,name).split(path.sep).join('/'));
  for(const [name,entry]of Object.entries(before)){
   if(!entry.executable||name==='post-commit')continue;
   await writeFile(path.join(owned,name),'#!/bin/sh\nexec '+hookPath(name)+' "$@"\n',{mode:0o700,flag:'wx'});
  }
  const legacy=before['post-commit']?.executable?hookPath('post-commit')+' "$@" || code=$?':'true';
  await writeFile(path.join(owned,'post-commit'),`#!/bin/sh\ncode=0\n${legacy}\nprintf '%s\\n' "$code" > ${quote(receipt.split(path.sep).join('/'))}\nexit "$code"\n`,{mode:0o700,flag:'wx'});
  return {directory:owned,current:async()=>hash(JSON.stringify(await capture()))===fingerprint,
   result:async()=>{try{const value=(await readBytes(receipt,64)).toString('utf8').trim();if(!/^(?:0|[1-9][0-9]{0,2})$/.test(value)||Number(value)>255)throw Error('Invalid');return Number(value);}catch{throw Error('PostCommit did not leave a valid completion receipt. The commit was retained for review.');}},
   close:async()=>{if(await realpath(owned)===owned)await rm(owned,{recursive:true});},
  };
 }catch(error){await rm(owned,{recursive:true});throw error;}
}
