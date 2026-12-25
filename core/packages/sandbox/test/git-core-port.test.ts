import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync,realpathSync,rmSync } from 'node:fs';
import { tmpdir,homedir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach,expect,it } from 'vitest';
import { floorContext } from '@mermaide/policy';
import { Sandbox,profileFromFloors } from '../src/index.ts';
const exec=promisify(execFile),cleanup:(()=>Promise<void>|void)[]=[];afterEach(async()=>{for(const f of cleanup.splice(0).reverse())await f();});
it.skipIf(process.platform!=='darwin')('keeps both Core TCP and other loopback services blocked under the scoped Git hook grant',async()=>{
 const root=realpathSync.native(mkdtempSync(join(tmpdir(),'mermaide-git-core-port-')));cleanup.push(()=>rmSync(root,{recursive:true,force:true}));
 const listen=async()=>{const server=createServer((_req,res)=>res.end('fixture'));await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));cleanup.push(()=>new Promise<void>((resolve,reject)=>server.close(error=>error?reject(error):resolve())));const address=server.address();if(!address||typeof address==='string')throw Error('No fixture port');return address.port;};
 const own=await listen(),other=await listen(),sandbox=await Sandbox.detect();
 const profile={...profileFromFloors(floorContext({workspace:root,home:homedir(),tempDirs:[root],git:{defaultBranches:()=>['main'],currentBranch:()=> 'main'}})),gitHookSocket:join(root,'hook.sock')};
 const program=`for(const [label,port] of [['own',${own}],['other',${other}]]){try{await fetch('http://127.0.0.1:'+port);process.exitCode=9;}catch{console.log(label+' blocked');}}`;
 const wrapped=await sandbox.wrap({file:process.execPath,args:['--input-type=module','-e',program],cwd:root,env:{PATH:process.env.PATH??''}},profile,{label:'git-core-port-test'});cleanup.push(wrapped.release);
 const result=await exec(wrapped.command,[...wrapped.args],{cwd:wrapped.cwd,env:{...wrapped.env},timeout:10000});expect(result.stdout).toBe('own blocked\nother blocked\n');expect(wrapped.sandboxed).toBe(true);
});

it.skipIf(process.platform!=='darwin')('admits only the owning private attachment socket for a Git child',async()=>{
 const {createServer:createSocketServer}=await import('node:net');const root=realpathSync.native(mkdtempSync(join(tmpdir(),'mermaide-git-core-socket-')));cleanup.push(()=>rmSync(root,{recursive:true,force:true}));
 const listen=async(name:string)=>{const file=join(root,name),server=createSocketServer(socket=>socket.end('fixture'));await new Promise<void>(resolve=>server.listen(file,resolve));cleanup.push(()=>new Promise<void>(resolve=>server.close(()=>resolve())));return file;};const own=await listen('own.sock'),other=await listen('other.sock');
 const sandbox=await Sandbox.detect(),profile={...profileFromFloors(floorContext({workspace:root,home:homedir(),tempDirs:[root],git:{defaultBranches:()=>['main'],currentBranch:()=> 'main'}})),gitHookSocket:own};
 const program=`import {createConnection} from 'node:net';const get=path=>new Promise((resolve,reject)=>{const s=createConnection(path);let text='';s.on('data',b=>text+=b);s.on('end',()=>resolve(text));s.on('error',reject);});console.log(await get(${JSON.stringify(own)}));try{await get(${JSON.stringify(other)});process.exitCode=9;}catch{console.log('other blocked');}`;
 const wrapped=await sandbox.wrap({file:process.execPath,args:['--input-type=module','-e',program],cwd:root,env:{PATH:process.env.PATH??''}},profile,{label:'git-core-socket-test'});cleanup.push(wrapped.release);
 const result=await exec(wrapped.command,[...wrapped.args],{cwd:wrapped.cwd,env:{...wrapped.env},timeout:10000});expect(result.stdout).toBe('fixture\nother blocked\n');expect(wrapped.sandboxed).toBe(true);
});

it.skipIf(process.platform!=='darwin')('keeps other private broker entries unreadable while admitting only the owning socket metadata',async()=>{
 const {createServer:createSocketServer}=await import('node:net');const {mkdirSync}=await import('node:fs');const parent=realpathSync.native(mkdtempSync(join(tmpdir(),'git-private-'))),workspace=join(parent,'workspace'),root=join(parent,'broker');mkdirSync(workspace);mkdirSync(root);cleanup.push(()=>rmSync(parent,{recursive:true,force:true}));
 // Git children run in a workspace beside the private broker; broker contents remain denied.
 const own=join(root,'own.sock'),server=createSocketServer(socket=>socket.end('fixture'));await new Promise<void>(resolve=>server.listen(own,resolve));cleanup.push(()=>new Promise<void>(resolve=>server.close(()=>resolve())));
 const {writeFileSync}=await import('node:fs');writeFileSync(join(root,'other-private'),'private-canary');
 const base=profileFromFloors(floorContext({workspace,home:homedir(),tempDirs:[workspace],git:{defaultBranches:()=>['main'],currentBranch:()=> 'main'}})),profile={...base,denyRead:{...base.denyRead,paths:[root]},gitHookSocket:own};
 const program=`import fs from 'node:fs';import {createConnection} from 'node:net';fs.lstatSync(${JSON.stringify(root)});fs.lstatSync(${JSON.stringify(own)});for(const action of [()=>fs.readdirSync(${JSON.stringify(root)}),()=>fs.readFileSync(${JSON.stringify(join(root,'other-private'))})]){try{action();process.exitCode=9;}catch{console.log('private blocked');}}await new Promise((resolve,reject)=>{const s=createConnection(${JSON.stringify(own)});s.on('data',b=>console.log(b.toString()));s.on('end',resolve);s.on('error',reject);});`;
 const sandbox=await Sandbox.detect(),wrapped=await sandbox.wrap({file:process.execPath,args:['--input-type=module','-e',program],cwd:workspace,env:{PATH:process.env.PATH??''}},profile,{label:'git-private-socket-test'});cleanup.push(wrapped.release);
 const result=await exec(wrapped.command,[...wrapped.args],{cwd:wrapped.cwd,env:{...wrapped.env},timeout:10000});expect(result.stdout).toBe('private blocked\nprivate blocked\nfixture\n');expect(wrapped.sandboxed).toBe(true);
});
