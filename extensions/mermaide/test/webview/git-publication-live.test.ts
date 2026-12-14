import { execFileSync } from 'node:child_process';
import { chmodSync,existsSync,mkdtempSync,readFileSync,realpathSync,rmSync,writeFileSync } from 'node:fs';
import { homedir,tmpdir } from 'node:os';
import { delimiter,join } from 'node:path';
import { afterEach,expect,it } from 'vitest';
import { AttentionList,GitWorkflowPlan,GitWorkflowResult,Session } from '@mermaide/protocol';
import { startCore,type Cleanup } from './support/live-core.ts';
const cleanups:Cleanup[]=[];afterEach(async()=>{for(const close of cleanups.splice(0).reverse())await close();});
const windows=process.platform==='win32';
const nullDevice=windows?'NUL':'/dev/null';

function fixtureGit():string {
 const stdout=windows
  ? execFileSync(join(process.env.SystemRoot!,'System32','where.exe'),['git.exe'],{encoding:'utf8'})
  : execFileSync('/bin/sh',['-c','command -v git'],{encoding:'utf8'});
 return realpathSync.native(stdout.trim().split(/\r?\n/,1)[0]!);
}

function writeFixtureCommand(bin:string,name:string,source:string):void {
 const executable=join(bin,name);
 if(windows){
  const script=join(bin,`${name}.mjs`);
  writeFileSync(script,source);
  // Publication keeps Bash from rewriting reviewed arguments. Give native Node a Windows path too.
  const nativePath=script.replaceAll('\\','/').replaceAll("'","'\\''");
  writeFileSync(executable,`#!/bin/sh\nexec node '${nativePath}' "$@"\n`);
 }else writeFileSync(executable,`#!/usr/bin/env node\n${source}`);
 chmodSync(executable,0o755);
}

it('uses memory-only named credentials for fake hosting CLIs and still waits for an explicit push permission',async()=>{
 const bin=realpathSync.native(mkdtempSync(join(process.platform==='linux'?homedir():tmpdir(),'mermaide-hosting-bin-')));cleanups.push(()=>rmSync(bin,{recursive:true,force:true}));const canary='fixture-hosting-token-no-real-credential';
 const realGit=fixtureGit();
 const gitEnv={...Object.fromEntries(Object.entries(process.env).filter(([name])=>!/^GIT_/i.test(name))),GIT_CONFIG_GLOBAL:nullDevice,GIT_CONFIG_NOSYSTEM:'1',GIT_AUTHOR_NAME:'Fixture',GIT_AUTHOR_EMAIL:'fixture@invalid',GIT_COMMITTER_NAME:'Fixture',GIT_COMMITTER_EMAIL:'fixture@invalid'};
 const gitBash=windows?realpathSync.native(join(execFileSync(realGit,['--exec-path'],{encoding:'utf8',env:gitEnv}).trim(),'..','..','..','usr','bin','bash.exe')):null;
 writeFixtureCommand(bin,'gh',`import fs from 'node:fs';
if(process.env.GH_TOKEN!==${JSON.stringify(canary)})process.exit(11);
const args=process.argv.slice(2);
if(!args.includes('--head')||!fs.readFileSync(args[args.indexOf('--body-file')+1],'utf8').includes('Cost unavailable'))process.exit(12);
console.log('https://github.com/fixture/repo/pull/1');
console.log(process.env.GH_TOKEN);
`);
 writeFixtureCommand(bin,'git',`import fs from 'node:fs';
import {spawnSync} from 'node:child_process';
const args=process.argv.slice(2);
if(!args.includes('push')){
 const child=spawnSync(${JSON.stringify(realGit)},args,{stdio:'inherit'});
 process.exit(child.status??1);
}
const bash=${JSON.stringify(gitBash)};
if(bash&&!args.includes('core.hooksPath=NUL'))process.exit(14);
const askpass=process.env.GIT_ASKPASS;
const pass=spawnSync(bash??askpass,bash?[askpass,'Password']:['Password'],{encoding:'utf8'});
if(pass.status!==0||pass.stdout.trim()!==${JSON.stringify(canary)})process.exit(13);
fs.writeFileSync('.git/fake-push',JSON.stringify(args));
console.log('*\\t'+args.at(-1)+'\\t[new branch]');
console.log('Done');
console.log('fixture pushed');
console.log(pass.stdout.trim());
`);
 const core=await startCore(cleanups,{env:{PATH:bin+delimiter+process.env.PATH},replies:[],files:{'.mermaide/permissions.yaml':"version: 1\nrules:\n  - { kind: shell, pattern: '**', decision: allow }\n",'.mermaide/specs/demo/requirements.md':'# Requirements\n','.mermaide/specs/demo/design.md':'# Design\n','.mermaide/specs/demo/tasks.md':'- [ ] 1. Fixture\n','.mermaide/specs/demo/spec.json':JSON.stringify({version:1,workflow:'requirements-first',phase:'executing',approvals:{}})}});
 const git=(...args:string[])=>execFileSync(realGit,['-C',core.workspace,...args],{encoding:'utf8',env:gitEnv}).trim();
 // Windows has no OS sandbox. Keep an accidentally resolved real CLI on loopback.
 const origin=windows?'https://127.0.0.1:1/fixture/repo.git':'https://github.com/fixture/repo.git';
 git('init','-b','main');git('add','.');git('commit','-m','fixture');git('remote','add','origin',origin);git('update-ref','refs/remotes/origin/main',git('rev-parse','HEAD'));git('symbolic-ref','refs/remotes/origin/HEAD','refs/remotes/origin/main');git('switch','-c','feature');
 const call=async(route:Parameters<typeof core.bridge.call>[0],request:unknown={})=>{const result=await core.bridge.call(route,request);if(!result.ok)throw Error(result.error.message);return result.value;};
 await call('putSecret',{params:{name:'env:GH_TOKEN'},body:{value:canary}});
 if(windows)await call('putSecret',{params:{name:'env:MERMAIDE_GIT_TOKEN'},body:{value:canary}});
 const session=Session.parse(await call('createSession',{body:{title:'Publication fixture',mode:'supervised'}})),spec={id:'demo',root:'.mermaide/specs'};
 const pr=GitWorkflowPlan.parse(await call('planGitWorkflow',{body:{action:'pr',client:'gh',spec,sessionId:session.id}}));expect(pr.description).not.toContain(canary);
 const prResult=GitWorkflowResult.parse(await call('applyGitWorkflow',{body:{id:pr.id,approvalHash:pr.approvalHash,reviewed:true}}));expect(prResult.message).toContain('https://github.com/fixture/repo/pull/1');expect(prResult.message).not.toContain(canary);
 const push=GitWorkflowPlan.parse(await call('planGitWorkflow',{body:{action:'push',spec,sessionId:session.id}}));expect(push.description).toContain(git('rev-parse','HEAD')+':refs/heads/feature');
 let settled=false;const pending=call('applyGitWorkflow',{body:{id:push.id,approvalHash:push.approvalHash,reviewed:true}}).finally(()=>{settled=true;});
 let card:ReturnType<typeof AttentionList.parse>['attention'][number]|undefined;
 await expect.poll(async()=>{card=AttentionList.parse(await call('listAttention',{query:{session:session.id,status:'pending'}})).attention.find(value=>value.kind==='permission');return Boolean(card);},{timeout:10000}).toBe(true);expect(settled).toBe(false);
 expect(JSON.stringify(card)).not.toContain(canary);expect(existsSync(join(core.workspace,'.git/fake-push'))).toBe(false);
 await call('answerAttention',{params:{id:card!.id},body:{optionId:'allow'}});
 const pushResult=GitWorkflowResult.parse(await pending);expect(pushResult.message).toContain('fixture pushed');expect(pushResult.message).not.toContain(canary);
 const args=JSON.parse(readFileSync(join(core.workspace,'.git/fake-push'),'utf8')) as string[];expect(args).toContain(git('rev-parse','HEAD')+':refs/heads/feature');expect(JSON.stringify(args)).not.toContain(canary);expect(core.bodies).toHaveLength(0);
},30000);
