import { execFile } from 'node:child_process';
import { mkdtemp,realpath,rm,writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { expect,it } from 'vitest';
import { createSpecSourceIdentity } from '../src/spec-source-identity.ts';
const execute=promisify(execFile);
it('keeps verified deletion content stable when Git later removes its absent index entry',async()=>{
 const root=await realpath(await mkdtemp(join(tmpdir(),'mermaide-git-delete-proof-'))),git=async(...args:string[])=>(await execute('git',['-C',root,...args],{env:{...process.env,GIT_CONFIG_GLOBAL:'/dev/null',GIT_CONFIG_NOSYSTEM:'1',GIT_AUTHOR_NAME:'Fixture',GIT_AUTHOR_EMAIL:'fixture@invalid',GIT_COMMITTER_NAME:'Fixture',GIT_COMMITTER_EMAIL:'fixture@invalid'}})).stdout;
 try{await git('init','-b','main');await writeFile(join(root,'obsolete.txt'),'before\n');await git('add','.');await git('commit','-m','fixture');const source=createSpecSourceIdentity({workspace:root,readAccess:()=>({allowed:true})}),initial=await source.capture();await rm(join(root,'obsolete.txt'));const verified=await source.capture();expect(verified.contentSha256).not.toBe(initial.contentSha256);await git('add','--all');await git('commit','-m','verified deletion');const committed=await source.capture();expect(committed.contentSha256).toBe(verified.contentSha256);expect(committed.revision).not.toBe(verified.revision);expect(committed.complete).toBe(true);}finally{await rm(root,{recursive:true,force:true});}
});

it('does not let inherited Git environment redirect source evidence to another repository',async()=>{
 const root=await realpath(await mkdtemp(join(tmpdir(),'mermaide-git-env-proof-'))),other=await realpath(await mkdtemp(join(tmpdir(),'mermaide-git-env-other-')));
 const git=async(directory:string,...args:string[])=>execute('git',['-C',directory,...args],{env:{...Object.fromEntries(Object.entries(process.env).filter(([name])=>!/^GIT_/i.test(name))),GIT_CONFIG_GLOBAL:'/dev/null',GIT_CONFIG_NOSYSTEM:'1',GIT_AUTHOR_NAME:'Fixture',GIT_AUTHOR_EMAIL:'fixture@invalid',GIT_COMMITTER_NAME:'Fixture',GIT_COMMITTER_EMAIL:'fixture@invalid'}});
 const prior=process.env.GIT_DIR;
 try{for(const [directory,file]of [[root,'source.txt'],[other,'other.txt']] as const){await git(directory,'init','-b','main');await writeFile(join(directory,file),'fixture\n');await git(directory,'add','.');await git(directory,'commit','-m','fixture');}
 const before=await createSpecSourceIdentity({workspace:root,readAccess:()=>({allowed:true})}).capture();process.env.GIT_DIR=join(other,'.git');const after=await createSpecSourceIdentity({workspace:root,readAccess:()=>({allowed:true})}).capture();expect(after).toEqual(before);
 }finally{if(prior===undefined)delete process.env.GIT_DIR;else process.env.GIT_DIR=prior;await rm(root,{recursive:true,force:true});await rm(other,{recursive:true,force:true});}
});
