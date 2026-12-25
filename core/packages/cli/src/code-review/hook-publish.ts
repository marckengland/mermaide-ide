import { spawn } from "node:child_process";
import { constants } from "node:fs";
import { lstat,open,realpath } from "node:fs/promises";
/** The child's current directory pins the admitted vnode even if an ancestor is swapped. */
const PUBLISH=String.raw`
import * as fs from 'node:fs';import {randomBytes} from 'node:crypto';
let text='';for await(const part of process.stdin){text+=part;if(Buffer.byteLength(text)>131072)throw Error('Payload too large');}
const input=JSON.parse(text),directory=fs.openSync('.',fs.constants.O_RDONLY|fs.constants.O_DIRECTORY),temporary='.mermaide-review-'+randomBytes(16).toString('hex');let identity,published=false;
const same=(a,b)=>a.dev===b.dev&&a.ino===b.ino;
const admitted=()=>{const current=fs.fstatSync(directory,{bigint:true});if(String(current.dev)!==input.dev||String(current.ino)!==input.ino||fs.realpathSync('.')!==input.directory)throw Error('Hook directory changed');};
const owned=name=>{try{const stat=fs.lstatSync(name,{bigint:true});return stat.isFile()&&!stat.isSymbolicLink()&&identity&&same(stat,identity);}catch{return false;}};
try{
 admitted();const fd=fs.openSync(temporary,fs.constants.O_WRONLY|fs.constants.O_CREAT|fs.constants.O_EXCL|fs.constants.O_NOFOLLOW,0o600);
 try{identity=fs.fstatSync(fd,{bigint:true});fs.writeFileSync(fd,input.script);fs.fsyncSync(fd);fs.fchmodSync(fd,0o700);}finally{fs.closeSync(fd);}
 const proceed=new Promise(resolve=>process.once('message',resolve));process.send({ready:true});if(await proceed!=='publish')throw Error('Publication cancelled');
 admitted();if(!owned(temporary)||fs.readFileSync(temporary,'utf8')!==input.script)throw Error('Staged hook changed');
 fs.linkSync(temporary,'pre-commit');published=true;
 if(!owned('pre-commit'))throw Error('Published hook changed');admitted();fs.fsyncSync(directory);
}catch(error){if(published&&owned('pre-commit'))fs.unlinkSync('pre-commit');process.stderr.write('Hook publication failed.\n');process.exitCode=1;}
finally{if(owned(temporary))fs.unlinkSync(temporary);fs.closeSync(directory);process.disconnect();}
`;
export function assertReviewHookSupported(): void {
 if(process.platform==="win32")throw new Error("Git hooks are disabled on Windows until the private broker is supported.");
}
export async function publishReviewHook(input:{directory:string;script:string;beforePublish?:()=>Promise<void>}):Promise<void> {
 assertReviewHookSupported();
 if(Buffer.byteLength(input.script)>65536)throw new Error("Hook script exceeds 64 KiB.");
 const before=await lstat(input.directory,{bigint:true});if(!before.isDirectory()||before.isSymbolicLink()||await realpath(input.directory)!==input.directory)throw new Error("Hook directory is not admitted.");
 const pinned=await open(input.directory,constants.O_RDONLY|constants.O_DIRECTORY|constants.O_NOFOLLOW);
 try{
  const stat=await pinned.stat({bigint:true});if(before.dev!==stat.dev||before.ino!==stat.ino)throw new Error("Hook directory changed.");
  await new Promise<void>((resolve,reject)=>{
   const env=process.platform==="win32"?{SystemRoot:process.env.SystemRoot??""}:{};
   const child=spawn(process.execPath,["--input-type=module","-e",PUBLISH],{cwd:input.directory,env,stdio:["pipe","ignore","pipe","ipc"]});let ready=false,done=false;
   const finish=(error?:Error)=>{if(done)return;done=true;clearTimeout(timer);error?reject(error):resolve();};
   const timer=setTimeout(()=>{child.kill("SIGKILL");finish(new Error("Hook publication timed out; no incomplete final hook was installed."));},10000);
   child.stderr!.resume();child.stdin!.on("error",()=>undefined);child.on("error",()=>finish(new Error("Hook publisher could not start.")));child.on("exit",code=>finish(code===0?undefined:new Error("Hook publication failed; existing hooks were preserved.")));
   child.on("message",message=>{if(ready||typeof message!=="object"||message===null||!("ready"in message))return;ready=true;void Promise.resolve().then(()=>input.beforePublish?.()).then(()=>{if(child.connected)child.send("publish");},()=>{if(child.connected)child.send("cancel");});});
   child.stdin!.end(JSON.stringify({directory:input.directory,script:input.script,dev:String(stat.dev),ino:String(stat.ino)}));
  });
 }finally{await pinned.close();}
}
