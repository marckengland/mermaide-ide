import { createHash } from 'node:crypto';
import { lstat, realpath } from 'node:fs/promises';
import path from 'node:path';
import { ReviewGitReader } from '@mermaide/snapshot';
import { readBytes } from '../../../snapshot/src/worktree/files.ts';
export const hash=(value:string|Buffer)=>createHash('sha256').update(value).digest('hex');
export const quote=(value:string)=>"'"+value.replaceAll("'","'\\''")+"'";
export const gitCommand=(args:readonly string[])=>['git','--literal-pathspecs','-c','core.fsmonitor=false','-c','credential.helper=','-c','protocol.allow=never','-c','gc.auto=0',...args].map(quote).join(' ');
export class WorkflowGit {
 readonly reader:ReviewGitReader;
 readonly workspace:string;
 readonly allowed:(file:string)=>boolean|Promise<boolean>;
 constructor(workspace:string,allowed:(file:string)=>boolean|Promise<boolean>){this.workspace=workspace;this.allowed=allowed;this.reader=new ReviewGitReader(workspace,allowed);}
 async read(...args:string[]){return(await this.reader.run(args)).stdout.trim();}
 async state(allowUnborn=false){const head=allowUnborn?await this.reader.run(['rev-parse','--verify','HEAD^{commit}'],undefined,{expectedCodes:[128]}):null;const indexHash=await readBytes(path.join(this.workspace,'.git','index')).then(hash).catch(error=>{if(error.code==='ENOENT')return 'absent';throw error;});return {head:head?(head.code===0?head.stdout.trim():'unborn'):await this.reader.head(),branch:await this.read('symbolic-ref','--quiet','--short','HEAD'),index:await this.read('ls-files','--stage','-z'),indexHash,configHash:hash(await this.read('config','--local','--null','--list'))};}
 async dirty(){return new Set((await this.reader.run(['status','--porcelain=v1','-z','--untracked-files=all','--no-renames'])).stdout.split('\0').filter(Boolean).map(line=>line.slice(3)));}
 async indexClean(){return !(await this.read('diff','--cached','--name-only','-z','--'));}
 async file(file:string){
  if(!file||file.length>4096||/[\x00-\x1f\x7f]/.test(file)||file.split(/[\\/]/).some(p=>p==='..'||p==='.git')||path.isAbsolute(file))throw Error('Task path is outside the admitted workspace.');
  const absolute=path.resolve(this.workspace,file);if(!(await this.allowed(absolute)))throw Error('Task path is excluded.');
  let parent=path.dirname(absolute);for(;;){try{if(await realpath(parent)!==parent)throw Error('Task path has a linked parent.');break;}catch(error){if(!(error instanceof Error&&'code'in error&&error.code==='ENOENT'))throw error;const next=path.dirname(parent);if(next===parent)throw error;parent=next;}}
  const stat=await lstat(absolute).catch(error=>{if(error.code==='ENOENT')return null;throw error;});
  if(!stat)return 'deleted';if(!stat.isFile()||stat.isSymbolicLink())throw Error('Task path is linked or unsupported.');
  return hash(await readBytes(absolute,4*1024*1024))+':'+(stat.mode&0o777);
 }
}
