import {realpathSync} from 'node:fs';
import {connectCore} from '../connect.ts';
import {defaultDataDir} from '../discovery.ts';
import {startEditorHost,type EditorHost} from './server.ts';
import type {RemoteHandshake} from './target.ts';
export interface RemoteAttachOptions {workspace:string;dataDir?:string;serverRoot?:string;commit?:string;buildId?:string}
/** Internal SSH-only stdio protocol. Credentials never go to an interactive terminal or diagnostics. */
export async function runRemoteAttach(options:RemoteAttachOptions):Promise<number>{
 if(process.stdin.isTTY||process.stdout.isTTY){process.stderr.write('Remote attachment requires a private SSH stdio channel.\n');return 2;}
 const life=new AbortController(),end=()=>life.abort();process.stdin.once('end',end);process.stdin.once('error',end);process.stdout.once('error',end);process.once('SIGTERM',end);process.once('SIGINT',end);
 let core:Awaited<ReturnType<typeof connectCore>>|undefined,editor:EditorHost|undefined;
 try{
  const nonce=await new Promise<string>((resolve,reject)=>{let text='';const cleanup=()=>{clearTimeout(timer);process.stdin.removeListener('data',data);life.signal.removeEventListener('abort',cancel);};const cancel=()=>{cleanup();reject(Error());};const data=(chunk:Buffer)=>{text+=chunk.toString();if(text.length>65){cancel();return;}if(text.includes('\n')){cleanup();if(!/^[a-f0-9]{64}\n$/.test(text)){reject(Error());return;}resolve(text.trim());}};const timer=setTimeout(cancel,10000);process.stdin.on('data',data);life.signal.addEventListener('abort',cancel,{once:true});process.stdin.resume();if(life.signal.aborted)cancel();});
  const workspace=realpathSync.native(options.workspace),dataDir=options.dataDir??process.env.MERMAIDE_CORE_DATA_DIR??defaultDataDir();core=await connectCore({workspace,dataDir,startIfMissing:false,signal:life.signal});if(core.run.owner!=='daemon')throw Error();
  if(options.serverRoot){if(!options.commit||!options.buildId)throw Error();editor=await startEditorHost({root:options.serverRoot,dataDir,workspace,commit:options.commit,buildId:options.buildId,signal:life.signal});editor.signal.addEventListener('abort',end,{once:true});if(editor.signal.aborted)life.abort();}
  life.signal.throwIfAborted();const frame:RemoteHandshake={nonce,requestedWorkspace:options.workspace,run:core.run as RemoteHandshake['run'],token:core.token,...(editor?{server:{port:editor.port,pid:editor.pid,token:editor.token,commit:editor.commit,buildId:editor.buildId}}:{})};
  await new Promise<void>((resolve,reject)=>process.stdout.write(JSON.stringify(frame)+'\n',error=>error?reject(error):resolve()));
  await new Promise<void>(resolve=>{life.signal.addEventListener('abort',()=>resolve(),{once:true});if(life.signal.aborted)resolve();});return 0;
 }catch{process.stderr.write('Remote daemon attachment failed. Check the running daemon, private discovery and compatible installation.\n');return 1;}
 finally{life.abort();await editor?.close();await core?.close();process.stdin.removeListener('end',end);process.stdin.removeListener('error',end);process.stdout.removeListener('error',end);process.removeListener('SIGTERM',end);process.removeListener('SIGINT',end);process.stdin.destroy();}
}
