import { constants, closeSync, fstatSync, lstatSync, openSync, readSync, realpathSync } from "node:fs";
import { resolve, relative, sep } from "node:path";
import { MonitorCheck } from "@mermaide/protocol";
import type { Observation } from "./service.ts";
const MAX_BYTES=65_536;
interface Options {
 workspace:string;signal:AbortSignal;readAllowed(file:string):boolean;networkAllowed(url:URL):boolean;
 command(command:string):Promise<Observation>;
 fetch:(url:string,init:RequestInit)=>Promise<Response>;
 credential(reference:string):Promise<string>;
}
function fileObservation(file:string,options:Options):Observation{
 const root=realpathSync(options.workspace),absolute=resolve(root,file),inside=relative(root,absolute);
 if(!inside||inside===".."||inside.startsWith(".."+sep)||!options.readAllowed(absolute))throw new Error("Monitor file is not admitted.");
 let fd:number|undefined;
 try{
  let current=root;for(const part of inside.split(sep)){current=resolve(current,part);if(lstatSync(current).isSymbolicLink())throw new Error("Monitor files cannot traverse links.");}
  const canonical=realpathSync(absolute);if(canonical!==absolute||!options.readAllowed(canonical))throw new Error("Monitor file changed admission.");
  fd=openSync(absolute,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
  const stat=fstatSync(fd),named=lstatSync(absolute);
  if(!stat.isFile()||stat.ino!==named.ino||stat.dev!==named.dev||stat.size>MAX_BYTES||realpathSync(absolute)!==canonical||!options.readAllowed(canonical))throw new Error("Monitor file is not a bounded admitted regular file.");
  const bytes=Buffer.alloc(MAX_BYTES+1);const count=readSync(fd,bytes,0,bytes.length,0),after=fstatSync(fd);
  if(count>MAX_BYTES||after.size>MAX_BYTES||after.mtimeMs!==stat.mtimeMs||after.ctimeMs!==stat.ctimeMs||realpathSync(absolute)!==canonical||!options.readAllowed(canonical))throw new Error("Monitor file changed while reading.");
  return {exists:true,text:bytes.subarray(0,count).toString("utf8")};
 }catch(error){if(typeof error==="object"&&error!==null&&"code" in error&&error.code==="ENOENT")return {exists:false};throw error;}
 finally{if(fd!==undefined)closeSync(fd);}
}
async function boundedBody(response:Response):Promise<string>{
 const reader=response.body?.getReader();if(!reader)return "";const chunks:Uint8Array[]=[];let total=0;
 try{while(true){const chunk=await reader.read();if(chunk.done)break;total+=chunk.value.byteLength;if(total>MAX_BYTES)throw new Error("Monitor response exceeds its byte bound.");chunks.push(chunk.value);}return Buffer.concat(chunks).toString("utf8");}finally{await reader.cancel().catch(()=>{});reader.releaseLock();}
}
async function request(url:URL,options:Options,credential?:string):Promise<{status:number;text:string}>{
 const initialOrigin=url.origin;
 for(let hop=0;hop<=5;hop++){
  options.signal.throwIfAborted();if(!["https:","http:"].includes(url.protocol)||url.username||url.password||!options.networkAllowed(url))throw new Error("Monitor network destination is not admitted.");
  if(credential&&url.origin!==initialOrigin)throw new Error("Credentialed monitor redirects cannot change origin.");
  const response=await options.fetch(url.href,{method:"GET",redirect:"manual",signal:options.signal,headers:{accept:"application/json, text/plain;q=0.9, */*;q=0.1",...(credential?{authorization:`Bearer ${credential}`}:{})}});
  const next=response.headers.get("location");if([301,302,303,307,308].includes(response.status)&&next){await response.body?.cancel();if(hop===5)throw new Error("Too many monitor redirects.");const target=new URL(next,url);if(url.protocol==="https:"&&target.protocol!=="https:")throw new Error("Monitor redirects cannot downgrade TLS.");url=target;continue;}
  return {status:response.status,text:await boundedBody(response)};
 }
 throw new Error("Monitor request did not settle.");
}
/** These checks have no model interface. Text conditions are literal, never eval or regex. */
export async function runMonitorCheck(input:MonitorCheck,options:Options):Promise<Observation>{
 const check=MonitorCheck.parse(input);options.signal.throwIfAborted();
 if(check.kind==="command")return options.command(check.command);
 if(check.kind==="file")return fileObservation(check.path,options);
 if(check.kind==="http")return request(new URL(check.url),options);
 const suffix=check.kind==="pr"?`pulls/${check.number}`:`actions/runs/${check.runId}`;
 const url=new URL(`https://api.github.com/repos/${check.repository}/${suffix}`);
 if(!options.networkAllowed(url))throw new Error("Monitor hosting destination is not admitted.");
 const credential=check.credential?await options.credential(check.credential):undefined;
 const response=await request(url,options,credential);if(response.status!==200)throw new Error("Monitor hosting response was not successful.");
 const value:unknown=JSON.parse(response.text);if(typeof value!=="object"||value===null)throw new Error("Invalid monitor hosting response.");
 if(check.kind==="pr"&&"state" in value&&["open","closed"].includes(String(value.state)))return {state:"merged_at" in value&&typeof value.merged_at==="string"?"merged":String(value.state)};
 if(check.kind==="ci"&&"status" in value){const state="conclusion" in value&&typeof value.conclusion==="string"?value.conclusion:value.status;if(typeof state==="string"&&["queued","in_progress","success","failure","cancelled","skipped","timed_out","action_required","neutral","stale","pending","waiting","requested","completed"].includes(state))return {state};}
 throw new Error("Invalid monitor hosting state.");
}
