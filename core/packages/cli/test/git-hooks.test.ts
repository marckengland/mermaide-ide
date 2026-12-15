import { execFile,spawnSync } from 'node:child_process';
import { chmod,mkdir,mkdtemp,readFile,readdir,realpath,rm,writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach,expect,it } from 'vitest';
import { createGitHookInstaller } from '../src/git-workflow/hooks.ts';
const exec=promisify(execFile),roots:string[]=[];afterEach(async()=>{for(const root of roots.splice(0))await rm(root,{recursive:true,force:true});});
async function fixture(custom=false){
 const root=await realpath(await mkdtemp(join(tmpdir(),'mermaide-hook-chain-')));roots.push(root);
 await exec('git',['init','-b','main',root]);
 const directory=join(root,custom?'.husky/_':'.git/hooks');await mkdir(directory,{recursive:true});if(custom)await exec('git',['-C',root,'config','core.hooksPath','.husky/_']);
 const previous='#!/bin/sh\nprintf "legacy:%s\\n" "$(basename "$0")" >> "$HOOK_LOG"\n';await writeFile(join(directory,'pre-commit'),previous);await chmod(join(directory,'pre-commit'),0o755);
 const entry=join(root,'peer.mjs');await writeFile(entry,"import fs from 'node:fs';fs.appendFileSync(process.env.HOOK_LOG,process.argv[3]+'\\n');if(process.env.BLOCK_HOOK==='1')process.exit(2);");
 const installer=createGitHookInstaller({workspace:root,dataDir:join(root,'data'),executable:process.execPath,entry});
 const run=async(trigger='pre-commit',block=false)=>exec(join(directory,trigger),[],{cwd:root,env:{...process.env,HOOK_LOG:join(root,'events'),...(block?{BLOCK_HOOK:'1'}:{})}});
 return{root,directory,installer,run,previous,events:()=>readFile(join(root,'events'),'utf8')};
}
const windows=process.platform==='win32';

async function expectWindowsHooksDisabled(h:Awaited<ReturnType<typeof fixture>>,previous=h.previous){
 const entries=(await readdir(h.directory)).sort();
 await expect(h.installer.plan(false)).rejects.toThrow(/Git hooks are disabled on Windows/);
 await expect(h.installer.plan(true)).rejects.toThrow(/Git hooks are disabled on Windows/);
 expect((await readdir(h.directory)).sort()).toEqual(entries);
 expect(await readFile(join(h.directory,'pre-commit'),'utf8')).toBe(previous);
 await expect(h.events()).rejects.toMatchObject({code:'ENOENT'});
}

it.each([false,true])(windows?'leaves existing hooks alone on Windows (custom=%s)':'chains and restores an existing hook including Husky argv0 (custom=%s)',async custom=>{
 const h=await fixture(custom);
 if(windows)return expectWindowsHooksDisabled(h);
 const plan=await h.installer.plan(false);await plan.apply();await h.run();
 expect(await h.events()).toBe('PreCommit\nlegacy:pre-commit\n');expect(await readFile(join(h.directory,'pre-commit.mermaide-prev'),'utf8')).toBe(h.previous);
 const undo=await h.installer.plan(true);await undo.apply();expect(await readFile(join(h.directory,'pre-commit'),'utf8')).toBe(h.previous);
 await expect(readFile(join(h.directory,'post-commit'),'utf8')).rejects.toMatchObject({code:'ENOENT'});
});
it(windows?'refuses to install a Windows pre-commit shim':'does not run a previous pre-commit hook when Core blocks the commit',async()=>{
 const h=await fixture();
 if(windows)return expectWindowsHooksDisabled(h);
 await(await h.installer.plan(false)).apply();
 await expect(h.run('pre-commit',true)).rejects.toThrow();
 expect(await h.events()).toBe('PreCommit\n');
});
it(windows?'preserves edits to the existing Windows pre-commit hook':'rejects a hook changed after review and preserves its new bytes',async()=>{
 const h=await fixture(),edited='#!/bin/sh\nexit 9\n';
 if(windows){
  await writeFile(join(h.directory,'pre-commit'),edited);
  return expectWindowsHooksDisabled(h,edited);
 }
 const plan=await h.installer.plan(false);
 await writeFile(join(h.directory,'pre-commit'),edited);
 await expect(plan.apply()).rejects.toThrow(/changed|publication/i);
 expect(await readFile(join(h.directory,'pre-commit'),'utf8')).toContain('exit 9');
});
it(windows?'refuses Windows restoration without overwriting an edited hook':'refuses to restore over a subsequently edited installed hook',async()=>{
 const h=await fixture(),edited='#!/bin/sh\nexit 8\n';
 if(windows){
  await writeFile(join(h.directory,'pre-commit'),edited);
  return expectWindowsHooksDisabled(h,edited);
 }
 await(await h.installer.plan(false)).apply();
 await writeFile(join(h.directory,'pre-commit'),edited);
 await expect(h.installer.plan(true)).rejects.toThrow(/changed|owned/i);
 expect(await readFile(join(h.directory,'pre-commit'),'utf8')).toContain('exit 8');
});

it(windows?'refuses to start the Windows hook publication worker':'retains a concurrent replacement at the exact hook-removal boundary',async()=>{
 const h=await fixture();
 if(windows)return expectWindowsHooksDisabled(h);
 const source=await readFile(new URL('../src/git-workflow/hooks.ts',import.meta.url),'utf8'),worker=/const WORKER=String.raw`([\s\S]*?)`;/m.exec(source)?.[1];if(!worker)throw Error('Missing hook worker artifact');
 const injection=`import * as originalFs from 'node:fs';let injected=false;const replace=()=>{if(injected)return;injected=true;originalFs.writeFileSync('concurrent-entry','#!/bin/sh\\n# concurrent user hook\\n',{mode:493});originalFs.renameSync('concurrent-entry','pre-commit');originalFs.writeFileSync('race-injected','yes');};const fs=new Proxy(originalFs,{get(target,key){if(key==='unlinkSync')return name=>{if(name==='pre-commit')replace();return target.unlinkSync(name);};if(key==='renameSync')return (from,to)=>{if(from==='pre-commit')replace();return target.renameSync(from,to);};return target[key];}});`;
 const records=[{name:'pre-commit',script:'#!/bin/sh\n# owned pre\n',previous:{text:h.previous,mode:493}},{name:'post-commit',script:'#!/bin/sh\n# owned post\n',previous:null}],manifest={version:1,records},manifestName='.mermaide-git-hooks.json';
 const {stat}=await import('node:fs/promises'),directory=await stat(h.directory);const before={'pre-commit':{text:h.previous,mode:493},'pre-commit.mermaide-prev':null,'post-commit':null,'post-commit.mermaide-prev':null,[manifestName]:null};
 spawnSync(process.execPath,['--input-type=module','-e',worker.replace("import * as fs from 'node:fs';",injection)],{cwd:h.directory,env:{},input:JSON.stringify({directory:h.directory,dev:directory.dev,ino:directory.ino,before,manifest,manifestName,manifestEntry:{text:JSON.stringify(manifest),mode:384},remove:false})});
 expect(await readFile(join(h.directory,'race-injected'),'utf8')).toBe('yes');const files=await readdir(h.directory),contents=await Promise.all(files.map(name=>readFile(join(h.directory,name),'utf8')));expect(contents.some(text=>text.includes('# concurrent user hook'))).toBe(true);expect(contents.some(text=>text===h.previous)).toBe(true);
});

it(windows?'keeps files outside the hooks directory untouched on Windows':'never follows a hook symlink swapped in after its metadata check',async()=>{
 const h=await fixture(),outside=join(h.root,'outside.txt');await writeFile(outside,'outside-read-canary');
 if(windows){
  await expectWindowsHooksDisabled(h);
  expect(await readFile(outside,'utf8')).toBe('outside-read-canary');
  return;
 }
 const source=await readFile(new URL('../src/git-workflow/hooks.ts',import.meta.url),'utf8'),worker=/const WORKER=String.raw`([\s\S]*?)`;/m.exec(source)?.[1];if(!worker)throw Error('Missing hook worker artifact');
 const injection=`import * as originalFs from 'node:fs';let injected=false;const mark=bytes=>{if(String(bytes).includes('outside-read-canary'))originalFs.writeFileSync('outside-read','yes');};const fs=new Proxy(originalFs,{get(target,key){if(key==='lstatSync')return (...args)=>{const value=target.lstatSync(...args);if(args[0]==='pre-commit'&&!injected){injected=true;target.unlinkSync('pre-commit');target.symlinkSync(${JSON.stringify(outside)},'pre-commit');target.writeFileSync('race-injected','yes');}return value;};if(key==='readFileSync')return (...args)=>{const bytes=target.readFileSync(...args);mark(bytes);return bytes;};if(key==='readSync')return (...args)=>{const length=target.readSync(...args);mark(args[1]);return length;};return target[key];}});`;
 const records=[{name:'pre-commit',script:'#!/bin/sh\n# owned pre\n',previous:{text:h.previous,mode:493}},{name:'post-commit',script:'#!/bin/sh\n# owned post\n',previous:null}],manifest={version:1,records},manifestName='.mermaide-git-hooks.json';const {stat}=await import('node:fs/promises'),directory=await stat(h.directory);
 spawnSync(process.execPath,['--input-type=module','-e',worker.replace("import * as fs from 'node:fs';",injection)],{cwd:h.directory,env:{},input:JSON.stringify({directory:h.directory,dev:directory.dev,ino:directory.ino,before:{'pre-commit':{text:h.previous,mode:493},'pre-commit.mermaide-prev':null,'post-commit':null,'post-commit.mermaide-prev':null,[manifestName]:null},manifest,manifestName,manifestEntry:{text:JSON.stringify(manifest),mode:384},remove:false})});
 expect(await readFile(join(h.directory,'race-injected'),'utf8')).toBe('yes');await expect(readFile(join(h.directory,'outside-read'),'utf8')).rejects.toMatchObject({code:'ENOENT'});expect(await readFile(outside,'utf8')).toBe('outside-read-canary');
});
