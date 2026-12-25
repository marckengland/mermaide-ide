import { randomBytes,createHash } from 'node:crypto';
import { mkdirSync,mkdtempSync,readdirSync,realpathSync,rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createConnection } from 'node:net';
import { afterEach,expect,it } from 'vitest';
import { PROTOCOL_VERSION,RunFile } from '@mermaide/protocol';
import { startGitHookBroker,requestGitHook } from '../src/git-workflow/hook-broker.ts';
const cleanups:(()=>void|Promise<void>)[]=[];afterEach(async()=>{for(const close of cleanups.splice(0).reverse())await close();});
const windows=process.platform==='win32';
function brokerInput(){
 const directory=realpathSync.native(mkdtempSync(join(tmpdir(),'mermaide-git-broker-')));cleanups.push(()=>rmSync(directory,{recursive:true,force:true}));const dataDir=join(directory,'data');mkdirSync(dataDir,{mode:0o700});
 const token=randomBytes(32).toString('base64url'),run=RunFile.parse({workspace:directory,workspaceHash:createHash('sha256').update(directory).digest('hex').slice(0,32),pid:process.pid,port:12345,protocol:PROTOCOL_VERSION,version:'0.0.0-test',startedAt:new Date().toISOString(),tokenSha256:createHash('sha256').update(token).digest('hex')});
 let calls=0;
 const start=(hook:Parameters<typeof startGitHookBroker>[0]['hook']=async input=>{
  calls++;return{allowed:input.trigger==='PostCommit',message:input.trigger==='PreCommit'?'fixture denied':'fixture post'};
 })=>startGitHookBroker({dataDir,run,hook});
 return{start,dataDir,run,token,calls:()=>calls};
}
async function fixture(){
 const input=brokerInput(),broker=await input.start();cleanups.push(broker.close);
 const raw=(request:unknown)=>new Promise<string>((resolve,reject)=>{const socket=createConnection(broker.socketPath);let text='';socket.on('connect',()=>socket.end(JSON.stringify(request)+'\n'));socket.on('data',data=>text+=data);socket.on('end',()=>resolve(text));socket.on('error',reject);});
 return{...input,broker,raw};
}
const unavailable=/Git hooks are disabled on Windows/;
async function expectWindowsBrokerDisabled(h:ReturnType<typeof brokerInput>,hook?:Parameters<typeof startGitHookBroker>[0]['hook']){
 await expect(h.start(hook)).rejects.toThrow(unavailable);
 expect(readdirSync(h.dataDir)).toEqual([]);
 expect(h.calls()).toBe(0);
}

it(windows?'refuses both Git triggers on Windows while Git hooks are disabled':'runs only bounded Git trigger requests without disclosing a Core credential',async()=>{
 if(windows){
  const h=brokerInput();await expectWindowsBrokerDisabled(h);
  for(const trigger of ['PreCommit','PostCommit'] as const){
   await expect(requestGitHook({dataDir:h.dataDir,run:h.run,input:{trigger,chain:[]}})).rejects.toThrow(unavailable);
  }
  return;
 }
 const h=await fixture();expect(await requestGitHook({dataDir:h.dataDir,run:h.run,input:{trigger:'PreCommit',chain:[]}})).toEqual({allowed:false,message:'fixture denied'});expect(await requestGitHook({dataDir:h.dataDir,run:h.run,input:{trigger:'PostCommit',chain:[]}})).toEqual({allowed:true,message:'fixture post'});expect(h.calls()).toBe(2);
});
it(windows?'publishes no Windows endpoint for attachment or permission answers':'rejects attachment and permission-answer requests without invoking hooks or revealing a bearer',async()=>{
 if(windows)return expectWindowsBrokerDisabled(brokerInput());
 const h=await fixture(),nonce='a'.repeat(32);for(const request of [{nonce,run:h.run},{nonce,run:h.run,input:{trigger:'PreCommit',operation:'answerAttention',optionId:'allow'}}]){const reply=await h.raw(request);expect(reply).toContain('error');expect(reply).not.toContain(h.token);expect(JSON.parse(reply)).not.toHaveProperty('token');}expect(h.calls()).toBe(0);
});
it(windows?'refuses a broker request for a different Windows launch identity':'rejects a restarted or different workspace identity',async()=>{
 if(windows){
  const h=brokerInput();await expectWindowsBrokerDisabled(h);
  await expect(requestGitHook({dataDir:h.dataDir,run:{...h.run,port:54321},input:{trigger:'PreCommit',chain:[]}})).rejects.toThrow(unavailable);
  return;
 }
 const h=await fixture();await expect(requestGitHook({dataDir:h.dataDir,run:{...h.run,port:54321},input:{trigger:'PreCommit',chain:[]}})).rejects.toThrow(/identity|request|broker/i);expect(h.calls()).toBe(0);
});

it(windows?'declines to start the broker before admitting Windows hooks':'contains a synchronous hook admission error without crashing Core',async()=>{
 if(windows){
  let admissions=0;
  await expectWindowsBrokerDisabled(brokerInput(),()=>{admissions++;throw Error('fixture admission refused');});
  expect(admissions).toBe(0);
  return;
 }
 const h=await fixture();await h.broker.close();const broker=await startGitHookBroker({dataDir:h.dataDir,run:h.run,hook:()=>{throw Error('fixture admission refused');}});cleanups.push(broker.close);
 await expect(requestGitHook({dataDir:h.dataDir,run:h.run,input:{trigger:'PreCommit',chain:[]},signal:AbortSignal.timeout(1000)})).rejects.toThrow(/broker/i);
 const reply=await h.raw({nonce:'a'.repeat(32),run:h.run});expect(reply).toContain('Invalid Git hook request');
});
