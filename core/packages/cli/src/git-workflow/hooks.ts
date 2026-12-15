import { execFile } from 'node:child_process';
import { lstat,realpath } from 'node:fs/promises';
import path from 'node:path';
import { ReviewGitReader } from '@mermaide/snapshot';
import { readBytes } from '../../../snapshot/src/worktree/files.ts';
import { hash,quote } from './git.ts';
const manifestName='.mermaide-git-hooks.json';
interface Entry {text:string;mode:number;}
interface RecordEntry {name:'pre-commit'|'post-commit';script:string;previous:Entry|null;}
interface Manifest {version:1;records:RecordEntry[];}
const names=['pre-commit','pre-commit.mermaide-prev','post-commit','post-commit.mermaide-prev',manifestName];
const WORKER=String.raw`
import * as fs from 'node:fs';import {randomBytes} from 'node:crypto';
let raw='';for await(const chunk of process.stdin){raw+=chunk;if(raw.length>524288)throw Error('Input too large');}const p=JSON.parse(raw),same=(a,b)=>a.dev===b.dev&&a.ino===b.ino;
const read=name=>{try{
 const before=fs.lstatSync(name);if(!before.isFile()||before.isSymbolicLink()||before.size>131072)throw Error('Unsafe hook');
 const fd=fs.openSync(name,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK);
 try{const first=fs.fstatSync(fd);if(!same(before,first)||!first.isFile()||first.size>131072)throw Error('Hook changed');
 const bytes=Buffer.alloc(first.size+1);let length=0;while(length<bytes.length){const n=fs.readSync(fd,bytes,length,bytes.length-length,null);if(!n)break;length+=n;}
 const last=fs.fstatSync(fd);if(length!==first.size||first.mtimeMs!==last.mtimeMs||first.ctimeMs!==last.ctimeMs)throw Error('Hook changed');const text=bytes.subarray(0,length).toString('utf8');if(!Buffer.from(text).equals(bytes.subarray(0,length)))throw Error('Hook is not UTF-8');return{text,mode:last.mode&511};
 }finally{fs.closeSync(fd);}
 }catch(e){if(e.code==='ENOENT')return null;throw e;}};
const equal=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
const pin=fs.openSync('.',fs.constants.O_RDONLY|fs.constants.O_DIRECTORY),check=()=>{const s=fs.fstatSync(pin);if(s.dev!==p.dev||s.ino!==p.ino||fs.realpathSync('.')!==p.directory)throw Error('Hook directory changed');};
const publish=(name,entry)=>{const temporary='.mermaide-hook-'+randomBytes(16).toString('hex');const fd=fs.openSync(temporary,fs.constants.O_CREAT|fs.constants.O_EXCL|fs.constants.O_WRONLY|fs.constants.O_NOFOLLOW,384);try{fs.writeFileSync(fd,entry.text);fs.fchmodSync(fd,entry.mode);fs.fsyncSync(fd);}finally{fs.closeSync(fd);}try{check();fs.linkSync(temporary,name);}finally{fs.unlinkSync(temporary);}};
const retire=(name,expected)=>{
 check();const retained='.mermaide-retained-'+name.replace(/[^a-z0-9-]/gi,'-')+'-'+randomBytes(16).toString('hex');
 fs.renameSync(name,retained);
 if(!equal(read(retained),expected)){try{fs.linkSync(retained,name);}catch{}throw Error('Concurrent hook replacement retained for recovery');}
 return retained;
};
const restore=()=>{for(const r of [...p.manifest.records].reverse()){
 const current=read(r.name),ours={text:r.script,mode:448},backup=read(r.name+'.mermaide-prev');
 if(current&&!equal(current,ours)&&!equal(current,r.previous))throw Error('Hook is no longer owned');
 if(backup&&!equal(backup,r.previous))throw Error('Previous hook changed');
 if(equal(current,ours))retire(r.name,ours);
 if(r.previous&&!read(r.name)){if(!backup)throw Error('Previous hook is missing');fs.linkSync(r.name+'.mermaide-prev',r.name);}
 if(backup)retire(r.name+'.mermaide-prev',r.previous);
 }if(read(p.manifestName))retire(p.manifestName,p.manifestEntry);fs.fsyncSync(pin);};
try{check();for(const [name,expected]of Object.entries(p.before))if(!equal(read(name),expected))throw Error('Hook changed after review');
 if(p.remove){restore();}else{
  publish(p.manifestName,p.manifestEntry);
  try{for(const r of p.manifest.records){check();if(r.previous){if(!equal(read(r.name),r.previous))throw Error('Hook changed');fs.linkSync(r.name,r.name+'.mermaide-prev');retire(r.name,r.previous);}publish(r.name,{text:r.script,mode:448});}fs.fsyncSync(pin);}
  catch(error){try{restore();}catch{}throw error;}
 }
}catch{process.stderr.write('Git hook publication failed; retained originals and journal permit reviewed recovery.\n');process.exitCode=1;}finally{fs.closeSync(pin);}
`;
function script(input:{workspace:string;dataDir:string;executable:string;entry:string},record:RecordEntry){
 const trigger=record.name==='pre-commit'?'PreCommit':'PostCommit';
 const run=[input.executable,input.entry,'hook-run',trigger,'--workspace',input.workspace,'--data-dir',input.dataDir].map(quote).join(' ');
 const invoke=record.previous&&record.previous.mode&0o111?(/^#!\s*(?:\/bin\/(?:ba)?sh|\/usr\/bin\/env\s+sh)\s*(?:\r?\n|$)/.test(record.previous.text)?'( . "$previous" )':'"$previous" "$@"'):'true';
 return `#!/bin/sh\n# Mermaide reviewed Git hook; restore through Mermaide Git Workflow.\ncode=0\n${run} || code=$?\n${trigger==='PreCommit'?'[ "$code" -eq 0 ] || exit "$code"\n':''}previous="$0.mermaide-prev"\nlegacy=0\n${invoke} || legacy=$?\n[ "$code" -eq 0 ] || exit "$code"\nexit "$legacy"\n`;
}
export function createGitHookInstaller(input:{workspace:string;dataDir:string;executable:string;entry:string;allowed?:(file:string)=>boolean|Promise<boolean>}){
 if([input.workspace,input.dataDir,input.executable,input.entry].some(value=>/[\x00-\x1f\x7f]/.test(value)))throw Error('Hook paths cannot contain control characters.');
 return {async plan(remove:boolean){
  if(process.platform==='win32')throw Error('Mermaide Git hooks are disabled on Windows until the private broker is supported.');
  const root=await realpath(input.workspace),git=new ReviewGitReader(root,input.allowed??(()=>true));await git.admit();
  const configured=await git.run(['config','--local','--get','core.hooksPath'],undefined,{expectedCodes:[1]});
  const directory=path.resolve(root,configured.code===0?configured.stdout.trim():'.git/hooks'),relative=path.relative(root,directory);
  if(relative==='..'||relative.startsWith('..'+path.sep)||path.isAbsolute(relative)||await realpath(directory)!==directory||!(await lstat(directory)).isDirectory()||!(await(input.allowed?.(directory)??true)))throw Error('The active hooks directory must be contained, unlinked and allowed.');
  const read=async(name:string):Promise<Entry|null>=>{const file=path.join(directory,name);const stat=await lstat(file).catch(error=>{if(error.code==='ENOENT')return null;throw error;});if(!stat)return null;if(!(await(input.allowed?.(file)??true)))throw Error('A Git hook is excluded.');const bytes=await readBytes(file,131072);if(!Buffer.from(bytes.toString('utf8')).equals(bytes))throw Error('Only UTF-8 hook files can be chained.');return {text:bytes.toString('utf8'),mode:stat.mode&0o777};};
  const before=Object.fromEntries(await Promise.all(names.map(async name=>[name,await read(name)] as const)));
  let manifest:Manifest;
  if(remove){
   if(!before[manifestName])return {description:'No Mermaide Git hooks are installed.',identity:hash(JSON.stringify(before)),apply:async()=>{}};
   const value:unknown=JSON.parse(before[manifestName]!.text);
   if(typeof value!=='object'||value===null||!('version'in value)||value.version!==1||!('records'in value)||!Array.isArray(value.records)||value.records.length!==2)throw Error('The Git hook recovery journal is invalid.');
   manifest=value as Manifest;
   for(const record of manifest.records){if(!['pre-commit','post-commit'].includes(record.name)||typeof record.script!=='string'||(record.previous!==null&&(typeof record.previous?.text!=='string'||!Number.isInteger(record.previous.mode))))throw Error('The Git hook journal is invalid.');const current=before[record.name],backup=before[record.name+'.mermaide-prev'];if(current&&current.text!==record.script&&JSON.stringify(current)!==JSON.stringify(record.previous)||backup&&JSON.stringify(backup)!==JSON.stringify(record.previous))throw Error('A hook changed and is no longer owned. Restore it manually from the retained previous hook.');}
  }else{
   if(before[manifestName]||before['pre-commit.mermaide-prev']||before['post-commit.mermaide-prev'])throw Error('Existing Mermaide hooks or retained originals require reviewed restoration first.');
   manifest={version:1,records:(['pre-commit','post-commit'] as const).map(name=>{const record:RecordEntry={name,previous:before[name]??null,script:''};return {...record,script:script(input,record)};})};
  }
  if(Buffer.byteLength(JSON.stringify(manifest))>131072)throw Error('Git hook recovery journal exceeds its safe size.');
  const manifestEntry=before[manifestName]??{text:JSON.stringify(manifest),mode:0o600};
  const identity=hash(JSON.stringify({directory,before,manifest}));const description=`${remove?'Restore previous':'Install chained'} Git hooks in ${directory}. Existing bytes and modes are preserved. PreCommit can block a commit. PostCommit reports failure after the commit. The owning Core must already be running.\n\n${manifest.records.map(record=>`${record.name}:\n${record.script}\nPrevious hook:\n${record.previous?.text??'(none)'}`).join('\n')}`;
  return {description,identity,apply:async()=>{await git.admit();if(path.resolve(root,(await git.run(['config','--local','--get','core.hooksPath'],undefined,{expectedCodes:[1]})).stdout.trim()||'.git/hooks')!==directory)throw Error('The hooksPath changed.');const stat=await lstat(directory);if(await realpath(directory)!==directory)throw Error('Hook directory changed.');
   const child=execFile(process.execPath,['--input-type=module','-e',WORKER],{cwd:directory,env:process.platform==='win32'?{SystemRoot:process.env.SystemRoot??''}:{},timeout:10000,maxBuffer:8192});child.stdin?.on('error',()=>{});child.stdin?.end(JSON.stringify({directory,dev:stat.dev,ino:stat.ino,before,manifest,manifestName,manifestEntry,remove}));await new Promise<void>((resolve,reject)=>{child.on('error',reject);child.on('close',code=>code===0?resolve():reject(Error('Git hook publication failed; previous hooks were preserved for recovery.')));});
  }};
 }};
}
