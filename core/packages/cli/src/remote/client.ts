import {createClient,PROTOCOL_VERSION,type SessionId} from '@mermaide/protocol';
import {coreFetch} from '../core-http.ts';
import type {ConnectedCore} from '../connect.ts';
import {SshSession} from './ssh.ts';
import type {RemoteTarget} from './target.ts';
export interface RemoteCore extends ConnectedCore {readonly ssh:SshSession;readonly baseUrl:string}
export async function connectRemoteCore(target:RemoteTarget,options:{signal?:AbortSignal;sessionId?:SessionId}={}):Promise<RemoteCore>{
 const ssh=await SshSession.open(target,options);
 try{const {run,token}=ssh.handshake,port=await ssh.forward(run.port),baseUrl='http://127.0.0.1:'+port,client=createClient({baseUrl,token,fetch:coreFetch({port,hostPort:run.port,token,signal:ssh.signal})});
  const health=await client.call('health',{}),status=await client.call('coreStatus',{});
  if(!health.ok||health.value.protocol!==PROTOCOL_VERSION||health.value.version!==run.version||!status.ok||status.value.pid!==run.pid||status.value.workspace!==run.workspace||status.value.workspaceHash!==run.workspaceHash||status.value.startedAt!==run.startedAt||status.value.version!==run.version||status.value.protocol!==run.protocol)throw Error('Authenticated remote daemon identity changed during attachment.');
  if(options.sessionId){const session=await client.call('getSession',{params:{id:options.sessionId}});if(!session.ok)throw Error('The requested remote session is unavailable.');}
  return {transport:{port,hostPort:run.port},client,run,token,owned:false,signal:ssh.signal,ssh,baseUrl,close:()=>ssh.close()};
 }catch{await ssh.close();throw Error('The authenticated remote daemon could not be attached.');}
}
