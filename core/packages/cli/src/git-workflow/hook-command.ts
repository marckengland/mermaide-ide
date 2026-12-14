import { GitHookResult,SessionId } from '@mermaide/protocol';
import { readAttachRunFile } from '../connect.ts';
import { realpath } from 'node:fs/promises';
import path from 'node:path';
import { requestGitHook } from './hook-broker.ts';
import type { HookArgs } from './hook-args.ts';
/** A hook never starts a new Core or places its bearer token in arguments/environment. */
export async function runGitHook(args:HookArgs,defaults:{workspace:string;dataDir:string}){
 const controller=new AbortController(),stop=()=>controller.abort();process.on('SIGINT',stop);process.on('SIGTERM',stop);const timer=setTimeout(stop,90000);
 try{
  const workspace=await realpath(path.resolve(args.workspace??defaults.workspace)),dataDir=path.resolve(args.dataDir??defaults.dataDir),run=readAttachRunFile({workspace,dataDir});if(!run)throw Error('The owning Core is not running.');
  const answer=GitHookResult.parse(await requestGitHook({dataDir,run,input:{trigger:args.trigger,chain:[],...(process.env.MERMAIDE_GIT_SESSION?{sessionId:SessionId.parse(process.env.MERMAIDE_GIT_SESSION)}:{})},signal:controller.signal}));
  const current=readAttachRunFile({workspace,dataDir});if(!current||JSON.stringify(current)!==JSON.stringify(run))throw Error('The owning Core restarted during the Git hook.');
  if(answer.message)process.stderr.write(answer.message+'\n');return answer.allowed?0:1;
 }catch(error){const reason=error instanceof Error?error.message:'unknown attachment failure';process.stderr.write('Mermaide Git hook could not complete on the owning Core: '+reason.replace(/[\x00-\x1f\x7f]/g,' ').slice(0,512)+'. Start Mermaide and retry, or review restoration of the installed hooks.\n');return 1;}
 finally{clearTimeout(timer);process.off('SIGINT',stop);process.off('SIGTERM',stop);}
}
