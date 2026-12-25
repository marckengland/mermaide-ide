import { createHash, randomBytes } from 'node:crypto';
import { chmodSync,lstatSync,mkdirSync,unlinkSync } from 'node:fs';
import { createConnection,createServer,type Socket } from 'node:net';
import path from 'node:path';
import { z } from 'zod';
import { GitHookResult,RunFile,RunGitHook } from '@mermaide/protocol';
import { attachLocation,type AttachBroker } from '../attach-broker.ts';
const MAX_FRAME=65536,TIMEOUT=90000;
const Request=z.object({nonce:z.string().regex(/^[a-f0-9]{32}$/),run:RunFile,input:RunGitHook}).strict();
const Reply=z.object({nonce:Request.shape.nonce,run:RunFile,result:GitHookResult}).strict();
const same=(a:RunFile,b:RunFile)=>JSON.stringify(RunFile.parse(a))===JSON.stringify(RunFile.parse(b));
export function gitHookLocation(input:{dataDir:string;workspaceHash:string}){
 if(process.platform==='win32')throw Error('Git hooks are disabled on Windows until the private broker is supported.');
 const attach=attachLocation(input),name=createHash('sha256').update('git-hook\0'+attach.socketPath).digest('hex').slice(0,32);
 return {directory:attach.directory,socketPath:path.join(attach.directory,name+'.sock')};
}
function privateEntry(file:string,kind:'socket'|'directory'){
 const stat=lstatSync(file);if(stat.isSymbolicLink()||(kind==='socket'?!stat.isSocket():!stat.isDirectory())||stat.uid!==process.getuid?.()||(stat.mode&0o077)!==0)throw Error('Git hook broker must be private, user-owned and unlinked.');return stat;
}
async function listening(socketPath:string):Promise<boolean>{return new Promise(resolve=>{const socket=createConnection(socketPath);const finish=(value:boolean)=>{socket.destroy();resolve(value);};socket.once('connect',()=>finish(true));socket.once('error',(error:NodeJS.ErrnoException)=>finish(!['ENOENT','ECONNREFUSED'].includes(error.code??'')));socket.setTimeout(2000,()=>finish(true));});}
/** A separate capability endpoint: it cannot return a bearer or dispatch any Core API. */
export async function startGitHookBroker(input:{dataDir:string;run:RunFile;hook:(request:RunGitHook,signal:AbortSignal)=>Promise<GitHookResult>;signal?:AbortSignal}):Promise<AttachBroker>{
 const run=RunFile.parse(input.run),location=gitHookLocation({dataDir:input.dataDir,workspaceHash:run.workspaceHash});input.signal?.throwIfAborted();
 try{mkdirSync(location.directory,{mode:0o700});}catch(error){if((error as NodeJS.ErrnoException).code!=='EEXIST')throw error;}privateEntry(location.directory,'directory');
 try{const before=privateEntry(location.socketPath,'socket');if(await listening(location.socketPath))throw Error('A live Git hook broker already owns this endpoint.');const current=privateEntry(location.socketPath,'socket');if(before.dev!==current.dev||before.ino!==current.ino)throw Error('Git hook broker changed.');unlinkSync(location.socketPath);}catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;}
 const clients=new Set<Socket>();
 const server=createServer(socket=>{
  if(clients.size>=16){socket.destroy();return;}clients.add(socket);let frame=Buffer.alloc(0),answered=false;const abort=new AbortController();
  socket.setTimeout(TIMEOUT,()=>socket.destroy());socket.on('error',()=>{});socket.once('close',()=>{clients.delete(socket);abort.abort();});
  socket.on('data',(chunk:Buffer)=>{
   if(answered)return;if(frame.length+chunk.length>MAX_FRAME){socket.destroy();return;}frame=Buffer.concat([frame,chunk]);const newline=frame.indexOf(10);if(newline<0)return;answered=true;
   let request:z.infer<typeof Request>;
   try{if(frame.subarray(newline+1).length)throw Error('Multiple frames');request=Request.parse(JSON.parse(frame.subarray(0,newline).toString('utf8')));if(!same(request.run,run))throw Error('Identity');}
   catch{socket.end('{"error":"Invalid Git hook request or launch identity."}\n');return;}
   void Promise.resolve().then(()=>input.hook(request.input,abort.signal)).then(value=>{
    const result=GitHookResult.parse(value),reply=JSON.stringify({nonce:request.nonce,run,result})+'\n';if(Buffer.byteLength(reply)>MAX_FRAME)throw Error('Reply exceeds limit');if(!socket.destroyed)socket.end(reply);
   }).catch(()=>{if(!socket.destroyed)socket.end('{"error":"Git hook execution did not complete."}\n');});
  });
 });
 await new Promise<void>((resolve,reject)=>{server.once('error',reject);server.listen(location.socketPath,()=>{server.off('error',reject);resolve();});});
 chmodSync(location.socketPath,0o600);const bound=privateEntry(location.socketPath,'socket');let closing:Promise<void>|undefined;
 const close=()=>closing??=new Promise<void>(resolve=>{input.signal?.removeEventListener('abort',onAbort);for(const client of clients)client.destroy();server.close(()=>{try{const current=lstatSync(location.socketPath);if(current.isSocket()&&current.ino===bound.ino&&current.dev===bound.dev)unlinkSync(location.socketPath);}catch{}resolve();});});
 const onAbort=()=>{void close();};input.signal?.addEventListener('abort',onAbort,{once:true});if(input.signal?.aborted){await close();input.signal.throwIfAborted();}
 return {...location,close};
}
export async function requestGitHook(input:{dataDir:string;run:RunFile;input:RunGitHook;signal?:AbortSignal}):Promise<GitHookResult>{
 input.signal?.throwIfAborted();const run=RunFile.parse(input.run),location=gitHookLocation({dataDir:input.dataDir,workspaceHash:run.workspaceHash});privateEntry(location.directory,'directory');const before=privateEntry(location.socketPath,'socket'),nonce=randomBytes(16).toString('hex');
 const request=JSON.stringify(Request.parse({nonce,run,input:input.input}))+'\n';if(Buffer.byteLength(request)>MAX_FRAME)throw Error('Git hook request exceeds its limit.');
 return new Promise((resolve,reject)=>{
  const socket=createConnection(location.socketPath);let frame=Buffer.alloc(0),done=false;
  const finish=(error?:Error,result?:GitHookResult)=>{if(done)return;done=true;input.signal?.removeEventListener('abort',onAbort);socket.destroy();error?reject(error):resolve(result!);};
  const onAbort=()=>finish(Error('Git hook request cancelled.'));input.signal?.addEventListener('abort',onAbort,{once:true});if(input.signal?.aborted){onAbort();return;}
  socket.setTimeout(TIMEOUT,()=>finish(Error('Git hook broker timed out.')));socket.on('error',()=>finish(Error('The Git hook broker is unavailable.')));
  socket.once('connect',()=>{try{privateEntry(location.directory,'directory');const current=privateEntry(location.socketPath,'socket');if(current.dev!==before.dev||current.ino!==before.ino)throw Error('Changed');socket.write(request);}catch{finish(Error('Git hook broker identity changed.'));}});
  socket.on('data',(chunk:Buffer)=>{if(done)return;if(frame.length+chunk.length>MAX_FRAME){finish(Error('Git hook reply exceeds its limit.'));return;}frame=Buffer.concat([frame,chunk]);const newline=frame.indexOf(10);if(newline<0)return;
   try{if(frame.subarray(newline+1).length)throw Error('Multiple frames');const reply=Reply.parse(JSON.parse(frame.subarray(0,newline).toString('utf8')));if(reply.nonce!==nonce||!same(reply.run,run))throw Error('Identity');finish(undefined,reply.result);}catch{finish(Error('Git hook broker rejected the request or launch identity.'));}
  });socket.on('end',()=>{if(!done)finish(Error('Git hook broker ended without a reply.'));});
 });
}
