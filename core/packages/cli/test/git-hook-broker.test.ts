import { randomBytes,createHash } from 'node:crypto';
import { mkdirSync,mkdtempSync,realpathSync,rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createConnection } from 'node:net';
import { afterEach,expect,it } from 'vitest';
import { PROTOCOL_VERSION,RunFile } from '@mermaide/protocol';
import { startGitHookBroker,requestGitHook } from '../src/git-workflow/hook-broker.ts';
const cleanups:(()=>void|Promise<void>)[]=[];afterEach(async()=>{for(const close of cleanups.splice(0).reverse())await close();});
async function fixture(){
 const directory=realpathSync.native(mkdtempSync(join(tmpdir(),'mermaide-git-broker-')));cleanups.push(()=>rmSync(directory,{recursive:true,force:true}));const dataDir=join(directory,'data');mkdirSync(dataDir,{mode:0o700});
 const token=randomBytes(32).toString('base64url'),run=RunFile.parse({workspace:directory,workspaceHash:createHash('sha256').update(directory).digest('hex').slice(0,32),pid:process.pid,port:12345,protocol:PROTOCOL_VERSION,version:'0.0.0-test',startedAt:new Date().toISOString(),tokenSha256:createHash('sha256').update(token).digest('hex')});
 let calls=0;const broker=await startGitHookBroker({dataDir,run,hook:async input=>{calls++;return{allowed:input.trigger==='PostCommit',message:input.trigger==='PreCommit'?'fixture denied':'fixture post'};}});cleanups.push(broker.close);
 const raw=(request:unknown)=>new Promise<string>((resolve,reject)=>{const socket=createConnection(broker.socketPath);let text='';socket.on('connect',()=>socket.end(JSON.stringify(request)+'\n'));socket.on('data',data=>text+=data);socket.on('end',()=>resolve(text));socket.on('error',reject);});
 return{broker,dataDir,run,token,raw,calls:()=>calls};
}
it('runs only bounded Git trigger requests without disclosing a Core credential',async()=>{const h=await fixture();expect(await requestGitHook({dataDir:h.dataDir,run:h.run,input:{trigger:'PreCommit',chain:[]}})).toEqual({allowed:false,message:'fixture denied'});expect(await requestGitHook({dataDir:h.dataDir,run:h.run,input:{trigger:'PostCommit',chain:[]}})).toEqual({allowed:true,message:'fixture post'});expect(h.calls()).toBe(2);});
it('rejects attachment and permission-answer requests without invoking hooks or revealing a bearer',async()=>{const h=await fixture(),nonce='a'.repeat(32);for(const request of [{nonce,run:h.run},{nonce,run:h.run,input:{trigger:'PreCommit',operation:'answerAttention',optionId:'allow'}}]){const reply=await h.raw(request);expect(reply).toContain('error');expect(reply).not.toContain(h.token);expect(JSON.parse(reply)).not.toHaveProperty('token');}expect(h.calls()).toBe(0);});
it('rejects a restarted or different workspace identity',async()=>{const h=await fixture();await expect(requestGitHook({dataDir:h.dataDir,run:{...h.run,port:54321},input:{trigger:'PreCommit',chain:[]}})).rejects.toThrow(/identity|request|broker/i);expect(h.calls()).toBe(0);});

it('contains a synchronous hook admission error without crashing Core',async()=>{
 const h=await fixture();await h.broker.close();const broker=await startGitHookBroker({dataDir:h.dataDir,run:h.run,hook:()=>{throw Error('fixture admission refused');}});cleanups.push(broker.close);
 await expect(requestGitHook({dataDir:h.dataDir,run:h.run,input:{trigger:'PreCommit',chain:[]},signal:AbortSignal.timeout(1000)})).rejects.toThrow(/broker/i);
 const reply=await h.raw({nonce:'a'.repeat(32),run:h.run});expect(reply).toContain('Invalid Git hook request');
});
