import {spawn,type ChildProcess} from 'node:child_process';
import {randomBytes} from 'node:crypto';
import {lstatSync,mkdtempSync,readFileSync,realpathSync,rmSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {ensurePrivateDir} from '../runfile.ts';
export interface EditorHost {readonly port:number;readonly token:string;readonly pid:number;readonly commit:string;readonly buildId:string;readonly signal:AbortSignal;close():Promise<void>}
/** Remote workspace extension host from the exact pinned Mermaide build; no downloads or legal acceptance. */
export async function startEditorHost(input:{root:string;dataDir:string;workspace:string;commit:string;buildId:string;signal?:AbortSignal}):Promise<EditorHost>{
 input.signal?.throwIfAborted();const root=realpathSync.native(input.root),productFile=join(root,'product.json');if(lstatSync(productFile).size>65536)throw Error('Incompatible remote server metadata.');
 const product=JSON.parse(readFileSync(productFile,'utf8')) as Record<string,unknown>;
 if(product.applicationName!=='mermaide'||product.commit!==input.commit||product.mermaideRemoteBuild!==input.buildId||!/^[a-f0-9]{64}$/.test(input.buildId)||!/^[a-f0-9]{40}$/.test(input.commit))throw Error('Install a matching Mermaide remote server before connecting.');
 if(product.serverLicensePrompt)throw Error('This server has an unreviewed license prompt; remote startup is refused.');
 const state=join(input.dataDir,'remote');ensurePrivateDir(state);const serverData=join(state,'server');ensurePrivateDir(serverData);const lease=mkdtempSync(join(state,'host-')),file=join(lease,'token'),token=randomBytes(32).toString('hex');writeFileSync(file,token,{flag:'wx',mode:0o600});
 const env:NodeJS.ProcessEnv={};for(const name of ['PATH','HOME','USER','LOGNAME','TMPDIR','LANG','LC_ALL','SHELL','MERMAIDE_TEST','MERMAIDE_KEYCHAIN','MERMAIDE_KEYCHAIN_PROBE'])if(process.env[name]!==undefined)env[name]=process.env[name];env.MERMAIDE_CORE_DATA_DIR=input.dataDir;env.MERMAIDE_REMOTE_WORKSPACE=input.workspace;
 const child=spawn(join(root,'node'),[join(root,'out','server-main.js'),'--start-server','--host','127.0.0.1','--port','0','--connection-token-file',file,'--server-data-dir',serverData,'--telemetry-level','off'],{env,stdio:['ignore','pipe','pipe'],detached:true});child.stderr.resume();
 const lifetime=new AbortController();let group=child.pid;
 let closing:Promise<void>|undefined;
 const close=()=>{
  if(closing)return closing;
  closing=Promise.resolve().then(async()=>{
   lifetime.abort();const ownedGroup=group;group=undefined;
   const kill=(signal:NodeJS.Signals)=>{if(ownedGroup)try{process.kill(-ownedGroup,signal);}catch{}};
   if(ownedGroup){
    kill('SIGTERM');
    if(child.exitCode===null&&child.signalCode===null)await new Promise<void>(resolve=>{const timer=setTimeout(()=>kill('SIGKILL'),3000);child.once('exit',()=>{clearTimeout(timer);resolve();});});
    // The server can exit before its extension host. Its private process group
    // remains ours, and must not survive a disconnected SSH lease.
    kill('SIGKILL');
   }
   rmSync(lease,{recursive:true,force:true});
  });return closing;
 };
 child.once('exit',()=>{void close();});child.once('error',()=>{void close();});
 const abort=()=>{void close();};input.signal?.addEventListener('abort',abort,{once:true});
 try{
  const port=await new Promise<number>((resolve,reject)=>{let text='';const finish=(error?:Error,port?:number)=>{clearTimeout(timer);input.signal?.removeEventListener('abort',cancel);if(error)reject(error);else resolve(port!);};const fail=()=>finish(Error('Remote editor host could not start.'));const cancel=()=>finish(Error('Remote editor host startup was cancelled.'));const timer=setTimeout(fail,20000);input.signal?.addEventListener('abort',cancel,{once:true});child.once('error',fail);child.once('exit',fail);child.stdout.on('data',(chunk:Buffer)=>{text+=chunk.toString('utf8');if(text.length>65536){fail();return;}const match=text.match(/(?:^|\n)Extension host agent listening on ([0-9]+)(?:\r?\n|$)/);if(match){const port=Number(match[1]);if(port<1||port>65535){fail();return;}finish(undefined,port);}});if(input.signal?.aborted)cancel();});
  input.signal?.throwIfAborted();child.stdout.removeAllListeners('data');child.stdout.resume();return {port,token,pid:child.pid!,commit:input.commit,buildId:input.buildId,signal:lifetime.signal,close:async()=>{input.signal?.removeEventListener('abort',abort);await close();}};
 }catch{input.signal?.removeEventListener('abort',abort);await close();throw Error('Remote editor host startup failed.');}
}
