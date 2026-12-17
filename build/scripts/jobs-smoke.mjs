import {verifyMonitors} from "./monitors-smoke.mjs";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { connectCore } from "../../core/packages/cli/src/connect.ts";
const execute=promisify(execFile);
let childCalls=0;
const heldResponses=new Set();
export function jobsReply(body) {
 if(body.includes("MERMAIDE_MONITOR_AGENT"))return {delta:{role:"assistant",content:"Monitor investigation complete."},finish:"stop"};
 const request=JSON.parse(body),messages=request.messages ?? [];
 if(body.includes("MERMAIDE_DURABLE_ROOT")){
  if(messages.some(message=>message.role==="tool"))return {delta:{role:"assistant",content:"Durable parent finished."},finish:"stop"};
  return {delta:{role:"assistant",tool_calls:[{index:0,id:"durable-task",type:"function",function:{name:"task",arguments:JSON.stringify({description:"Durable child",prompt:"MERMAIDE_DURABLE_CHILD",agent:"general"})}}]},finish:"tool_calls"};
 }
 if(body.includes("MERMAIDE_DURABLE_CHILD")){
  childCalls++;
  return childCalls===1?{hold:response=>{heldResponses.add(response);response.once("close",()=>heldResponses.delete(response));}}:{delta:{role:"assistant",content:"Durable child finished."},finish:"stop"};
 }
 return undefined;
}
export async function verifyDurableJobs({platform,appRoot,workspace,dataDir,environment,waitFor,check,modelCalls,modelPort}){
 if(platform!=="darwin"&&platform!=="linux"){check(true,"packaged durable daemon recovery remains unverified on this platform (backlog)");return;}
 const node=join(appRoot,"core","node"),entry=join(appRoot,"core","mermaide.mjs");
 const modelsFile=join(dataDir,"durable-smoke-models.yaml");
 writeFileSync(modelsFile,`version: 1\nproviders:\n  durable: { name: Durable local fixture, sdk: lmstudio, api: "http://127.0.0.1:${modelPort}/v1", env: [] }\nmodels:\n  durable/model: { contextWindow: 100000, price: { input: 0, output: 0 } }\n`,{mode:0o600});
 const runtimeEnv={...environment,...(platform==="linux"?{HOME:homedir(),XDG_CONFIG_HOME:join(homedir(),".config")}:{}),MERMAIDE_MODELS_FILE:modelsFile,MERMAIDE_DEFAULT_MODEL:"durable/model"};
 const daemon=async action=>JSON.parse((await execute(node,[entry,"daemon",action,"--workspace",workspace,"--data-dir",dataDir,"--json"],{env:runtimeEnv,timeout:45000})).stdout);
 let core;
 try{
  await daemon("install");await daemon("start");core=await connectCore({workspace,dataDir,startIfMissing:false});
  const before=modelCalls(),session=await core.client.call("createSession",{body:{title:"Packaged durable queue",mode:"autopilot",model:"durable/model"}});
  if(!session.ok)throw Error("Durable queue session unavailable");
  const submitted=await core.client.call("createTurn",{params:{id:session.value.id},body:{prompt:"MERMAIDE_DURABLE_ROOT"}});
  if(!submitted.ok)throw Error("Durable queue turn unavailable");
  if(!await waitFor(async()=>modelCalls()>=before+2,30000))throw Error("Durable child did not start");
  const children=await core.client.call("listSessions",{});if(!children.ok)throw Error("Durable children unavailable");
  const child=children.value.sessions.find(item=>item.parent?.sessionId===session.value.id);if(!child)throw Error("Durable child missing");
  const oldPid=core.run.pid;
  await core.client.call("putJobControl",{body:{paused:true}});
  await core.close();core=undefined;process.kill(oldPid,"SIGKILL");
  const restarted=await waitFor(async()=>{try{const status=await daemon("status");return status.running&&status.pid!==oldPid?status:undefined;}catch{return undefined;}},45000);
  check(Boolean(restarted),"packaged service restarts after a real SIGKILL with durable delegation intent");if(!restarted)throw Error("Durable service did not restart");
  core=await connectCore({workspace,dataDir,startIfMissing:false});
  const queue=await core.client.call("listJobs",{});check(queue.ok&&queue.value.control.paused,"packaged queue retains dispatch pause across restart");
  await core.client.call("putJobControl",{body:{paused:false}});
  const completed=await waitFor(async()=>{const reply=await core.client.call("getTurn",{params:{id:submitted.value.id}});return reply.ok&&reply.value.state==="completed";},45000);
  check(Boolean(completed),"packaged durable parent completes after lease expiry and recovery");
  const after=await core.client.call("listSessions",{});check(after.ok&&after.value.sessions.filter(item=>item.parent?.sessionId===session.value.id).map(item=>item.id).join()===child.id,"packaged recovery reuses the exact child session");
  const history=await core.client.call("exportSession",{params:{id:session.value.id},query:{format:"json"}});
  check(history.ok&&JSON.parse(history.value.content).messages.flatMap(message=>message.content).filter(part=>part.type==="tool-result"&&part.output.includes("Durable child finished.")).length===1,"packaged recovered history includes exactly one child result");
  check(modelCalls()===before+4,"packaged crash proof uses four local fake calls and no paid provider");
  const cli=JSON.parse((await execute(node,[entry,"jobs","list","--json","--workspace",workspace,"--data-dir",dataDir],{env:runtimeEnv,timeout:15000})).stdout);
  check(cli.jobs.some(job=>job.id===`turn:${submitted.value.id}`&&job.status==="completed")&&!JSON.stringify(cli).includes("MERMAIDE_DURABLE_ROOT"),"packaged jobs CLI exposes completed metadata without private payloads");
  await verifyMonitors({core,node,entry,environment:runtimeEnv,workspace,dataDir,waitFor,check,modelCalls});
 }finally{for(const response of heldResponses)response.destroy();heldResponses.clear();await core?.close();await daemon("uninstall");rmSync(modelsFile,{force:true});}
}
