import {spawn,type ChildProcessWithoutNullStreams} from 'node:child_process';
import {randomBytes} from 'node:crypto';
import {lstatSync,mkdirSync,mkdtempSync,realpathSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {createServer,type Server,type Socket,type AddressInfo} from 'node:net';
import {RemoteTarget,parseRemoteHandshake,remoteCommand,type RemoteHandshake} from './target.ts';
const FAILURE='SSH connection could not establish a private remote daemon session.';
/** Shared with Core's exclusion pipeline. Never put SSH control sockets in model-readable storage. */
export const sshPrivateRoot=()=>join(realpathSync('/tmp'),'mermaide-ssh-'+process.getuid?.());
function privateDirectory(path:string){try{mkdirSync(path,{mode:0o700});}catch(error){if((error as NodeJS.ErrnoException).code!=='EEXIST')throw error;}const stat=lstatSync(path);if(!stat.isDirectory()||stat.isSymbolicLink()||stat.uid!==process.getuid?.()||(stat.mode&0o077)!==0)throw Error(FAILURE);}
async function terminate(child:ChildProcessWithoutNullStreams){if(child.exitCode!==null||child.signalCode!==null)return;await new Promise<void>(resolve=>{const timer=setTimeout(()=>child.kill('SIGKILL'),3000);child.once('exit',()=>{clearTimeout(timer);resolve();});child.kill('SIGTERM');});}
/** One authenticated SSH master. Socket listeners use kernel-assigned ports and backpressured SSH channels. */
export class SshSession {
 readonly handshake:RemoteHandshake;readonly controlPath:string;readonly signal:AbortSignal;
 readonly #master:ChildProcessWithoutNullStreams;readonly #controller:AbortController;readonly #directory:string;readonly #target:RemoteTarget;
 readonly #servers=new Set<Server>();readonly #sockets=new Set<Socket>();readonly #channels=new Set<ChildProcessWithoutNullStreams>();
 #closing:Promise<void>|undefined;
 private constructor(input:{master:ChildProcessWithoutNullStreams;directory:string;target:RemoteTarget;handshake:RemoteHandshake;controller:AbortController}){this.#master=input.master;this.#directory=input.directory;this.#target=input.target;this.handshake=input.handshake;this.#controller=input.controller;this.signal=input.controller.signal;this.controlPath=join(input.directory,'c');this.#master.once('exit',()=>{void this.close();});this.signal.addEventListener('abort',()=>{void this.close();},{once:true});}
 static async open(input:RemoteTarget,options:{signal?:AbortSignal}={}):Promise<SshSession>{
  if(process.platform==='win32')throw Error('Private SSH remote attachment on Windows is unverified.');
  const target=RemoteTarget.parse(input);options.signal?.throwIfAborted();const root=sshPrivateRoot();privateDirectory(root);const directory=mkdtempSync(join(root,'s-')),controlPath=join(directory,'c'),controller=new AbortController();
  let child:ChildProcessWithoutNullStreams|undefined;const abort=()=>controller.abort();options.signal?.addEventListener('abort',abort,{once:true});
  try{
   const args=[...(target.sshConfig?['-F',target.sshConfig]:[]),'-M','-T','-S',controlPath,'-o','ControlPersist=no','-o','BatchMode=yes','-o','StrictHostKeyChecking=yes','-o','ForwardAgent=no','-o','ClearAllForwardings=yes','-o','PermitLocalCommand=no','-o','ExitOnForwardFailure=yes','-o','ConnectTimeout=10','-o','ServerAliveInterval=15','-o','ServerAliveCountMax=3','--',target.host,remoteCommand(target)];
   child=spawn('/usr/bin/ssh',args,{stdio:['pipe','pipe','pipe'],windowsHide:true});child.stdin.on('error',()=>{});child.stderr.resume();
   const nonce=randomBytes(32).toString('hex'),master=child;
   const handshake=await new Promise<RemoteHandshake>((resolve,reject)=>{
    let text='',settled=false;const fail=()=>{if(settled){controller.abort();return;}settled=true;clearTimeout(timer);reject(Error(FAILURE));};
    const timer=setTimeout(fail,20000);master.once('error',fail);master.once('exit',fail);controller.signal.addEventListener('abort',fail,{once:true});
    master.stdout.on('data',(chunk:Buffer)=>{if(settled){if(chunk.toString().trim())controller.abort();return;}text+=chunk.toString('utf8');if(Buffer.byteLength(text)>65536){fail();return;}const newline=text.indexOf('\n');if(newline<0)return;try{if(text.slice(newline+1).trim())throw Error();const value=parseRemoteHandshake(text.slice(0,newline),nonce,target);settled=true;clearTimeout(timer);resolve(value);}catch{fail();}});
    master.stdin.write(nonce+'\n');if(controller.signal.aborted)fail();
   });
   if(controller.signal.aborted||child.exitCode!==null)throw Error(FAILURE);
   const stat=lstatSync(controlPath);if(!stat.isSocket()||stat.uid!==process.getuid?.()||(stat.mode&0o077)!==0)throw Error(FAILURE);
   const session=new SshSession({master,directory,target,handshake,controller});controller.signal.addEventListener('abort',()=>options.signal?.removeEventListener('abort',abort),{once:true});return session;
  }catch{controller.abort();options.signal?.removeEventListener('abort',abort);if(child)await terminate(child);rmSync(directory,{recursive:true,force:true});throw Error(FAILURE);}
 }
 forward(port:number):Promise<number>{
  if(!Number.isSafeInteger(port)||port<1||port>65535)throw Error('Invalid remote loopback port.');this.signal.throwIfAborted();
  const server=createServer(socket=>{
   if(this.signal.aborted||this.#channels.size>=64){socket.destroy();return;}
   // ProxyCommand=false prevents a missing control master from falling back to a new SSH connection.
   const child=spawn('/usr/bin/ssh',['-F','/dev/null','-S',this.controlPath,'-o','ControlMaster=no','-o','ProxyCommand=false','-o','BatchMode=yes','-o','StrictHostKeyChecking=yes','-T','-W','127.0.0.1:'+port,'--',this.#target.host],{stdio:['pipe','pipe','pipe'],windowsHide:true});
   this.#sockets.add(socket);this.#channels.add(child);child.stderr.resume();child.stdin.on('error',()=>socket.destroy());child.once('error',()=>socket.destroy());child.once('exit',()=>{this.#channels.delete(child);socket.destroy();});socket.once('error',()=>{});socket.once('close',()=>{this.#sockets.delete(socket);void terminate(child);});socket.pipe(child.stdin);child.stdout.pipe(socket);
  });this.#servers.add(server);
  return new Promise<number>((resolve,reject)=>{const fail=()=>{this.#servers.delete(server);server.close();reject(Error('Private SSH forwarding is unavailable.'));};server.once('error',fail);server.listen(0,'127.0.0.1',()=>{if(this.signal.aborted){fail();return;}resolve((server.address() as AddressInfo).port);});});
 }
 close():Promise<void>{if(this.#closing)return this.#closing;this.#closing=Promise.resolve().then(async()=>{for(const socket of this.#sockets)socket.destroy();await Promise.all([...this.#channels].map(terminate));await Promise.all([...this.#servers].map(server=>new Promise<void>(resolve=>server.close(()=>resolve()))));this.#master.stdin.end();if(this.#master.exitCode===null&&this.#master.signalCode===null){await new Promise<void>(resolve=>{const timer=setTimeout(()=>{void terminate(this.#master).then(resolve);},1500);this.#master.once('exit',()=>{clearTimeout(timer);resolve();});});}rmSync(this.#directory,{recursive:true,force:true});});this.#controller.abort();return this.#closing;}
}
