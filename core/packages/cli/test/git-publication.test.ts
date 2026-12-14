import { execFile } from 'node:child_process';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach,expect,it } from 'vitest';
import { SessionId } from '@mermaide/protocol';
import { GitPublication,prBody } from '../src/git-workflow/publish.ts';
const exec=promisify(execFile),roots:string[]=[];afterEach(async()=>{for(const root of roots.splice(0))await rm(root,{recursive:true,force:true});});
async function fixture(output?:string){
 const root=await realpath(await mkdtemp(join(tmpdir(),'mermaide-publish-')));roots.push(root);
 const git=async(...args:string[])=>(await exec('git',['-C',root,...args],{env:{...process.env,GIT_CONFIG_GLOBAL:'/dev/null',GIT_CONFIG_NOSYSTEM:'1',GIT_AUTHOR_NAME:'Fixture',GIT_AUTHOR_EMAIL:'fixture@invalid',GIT_COMMITTER_NAME:'Fixture',GIT_COMMITTER_EMAIL:'fixture@invalid'}})).stdout.trim();
 await git('init','-b','main');await writeFile(join(root,'file'),'fixture');await git('add','.');await git('commit','-m','fixture');await git('remote','add','origin','https://example.invalid/team/repo.git');await git('update-ref','refs/remotes/origin/main',await git('rev-parse','HEAD'));await git('symbolic-ref','refs/remotes/origin/HEAD','refs/remotes/origin/main');await git('switch','-c','feature');
 const commands:{command:string;alwaysAsk:boolean|undefined}[]=[];let now=Date.now();
 const ref={id:'demo',root:'.mermaide/specs' as const},sessionId=SessionId.parse('ses_00000000000000000000000000');
 const refspec=(await git('rev-parse','HEAD'))+':refs/heads/feature';
 const flow=new GitPublication({workspace:root,allowed:()=>true,spec:async()=>({...ref,git:{branchPerSpec:true,commitPerTask:true,baseBranch:'main'}}),configure:async()=>{},body:async()=> 'Summary\n\nVerification and cost unavailable.',execute:async(command,_session,_signal,alwaysAsk)=>{commands.push({command,alwaysAsk});return output??`To https://example.invalid/team/repo.git\n*\t${refspec}\t[new branch]\nDone\n`;},clock:()=>now});
 return{root,git,flow,commands,ref,sessionId,advance:()=>{now+=601000;}};
}
it('requires exact fresh one-use approval and always asks for a non-default branch push',async()=>{
 const h=await fixture(),plan=await h.flow.plan({action:'push',spec:h.ref,sessionId:h.sessionId});expect(h.commands).toHaveLength(0);
 await expect(h.flow.apply({id:plan.id,approvalHash:'0'.repeat(64),reviewed:true})).rejects.toThrow(/approval/i);
 await h.flow.apply({id:plan.id,approvalHash:plan.approvalHash,reviewed:true});expect(h.commands).toHaveLength(1);expect(h.commands[0]?.alwaysAsk).toBe(true);expect(h.commands[0]?.command).toContain((await h.git('rev-parse','HEAD'))+':refs/heads/feature');
 await expect(h.flow.apply({id:plan.id,approvalHash:plan.approvalHash,reviewed:true})).rejects.toThrow(/expired|used/i);
});
it('refuses a default branch and an unknown remote default',async()=>{const h=await fixture();await h.git('switch','main');await expect(h.flow.plan({action:'push',spec:h.ref,sessionId:h.sessionId})).rejects.toThrow(/default/i);await h.git('switch','feature');await h.git('symbolic-ref','--delete','refs/remotes/origin/HEAD');await expect(h.flow.plan({action:'push',spec:h.ref,sessionId:h.sessionId})).rejects.toThrow(/default/i);expect(h.commands).toHaveLength(0);});
it('invalidates changed HEAD and expired plans without publication',async()=>{const h=await fixture(),plan=await h.flow.plan({action:'push',spec:h.ref,sessionId:h.sessionId});await h.git('commit','--allow-empty','-m','new');await expect(h.flow.apply({id:plan.id,approvalHash:plan.approvalHash,reviewed:true})).rejects.toThrow(/changed/i);const next=await h.flow.plan({action:'pr',client:'gh',spec:h.ref,sessionId:h.sessionId});h.advance();await expect(h.flow.apply({id:next.id,approvalHash:next.approvalHash,reviewed:true})).rejects.toThrow(/expired/i);expect(h.commands).toHaveLength(0);});
it('generates an honest PR cost receipt with explicit missing evidence',()=>{const body=prBody({spec:'demo',summary:'Change',requirements:['39.9'],checks:[{command:'npm test',status:'passed'}],cost:{knownUsd:0.001,incomplete:true,calls:2}});expect(body).toContain('At least $0.001000 USD');expect(body).toContain('incomplete');expect(body).toContain('39.9');expect(body).toContain('npm test: passed');expect(prBody({spec:'demo',summary:'Change',requirements:[],checks:[],cost:null})).toContain('Cost unavailable');});

it.each([
 {request:{action:'pr',client:'gh'} as const,output:''},
 {request:{action:'pr',client:'glab'} as const,output:'Run glab auth login.'},
 {request:{action:'push'} as const,output:'*\tHEAD:refs/heads/unreviewed\t[new branch]\nDone\n'},
])('does not report completion without confirmation from the $request.action CLI',async({request,output})=>{
 const h=await fixture(output),plan=await h.flow.plan({...request,spec:h.ref,sessionId:h.sessionId});
 await expect(h.flow.apply({id:plan.id,approvalHash:plan.approvalHash,reviewed:true})).rejects.toThrow(/no confirmation/i);
 expect(h.commands).toHaveLength(1);
});

it('reports a GitLab merge request URL from the hosting CLI',async()=>{
 const url='https://gitlab.example.invalid/team/subgroup/repo/-/merge_requests/42';
 const h=await fixture(url),plan=await h.flow.plan({action:'pr',client:'glab',spec:h.ref,sessionId:h.sessionId});
 expect((await h.flow.apply({id:plan.id,approvalHash:plan.approvalHash,reviewed:true})).message).toContain(url);
});

it('does not publish when its deadline passes while the permission answer is pending',async()=>{
 const h=await fixture();let now=Date.now(),published=false;
 const flow=new GitPublication({workspace:h.root,allowed:()=>true,spec:async()=>({...h.ref,git:{baseBranch:'main'}}),configure:async()=>{},body:async()=>'',clock:()=>now,execute:async(_command,_session,_signal,_always,recheck)=>{now+=601000;await recheck?.();published=true;}});
 const plan=await flow.plan({action:'push',spec:h.ref,sessionId:h.sessionId});await expect(flow.apply({id:plan.id,approvalHash:plan.approvalHash,reviewed:true})).rejects.toThrow(/expired/i);expect(published).toBe(false);
});
