import {writeFileSync,rmSync} from "node:fs";
import {join} from "node:path";
import {execFile} from "node:child_process";
import {promisify} from "node:util";
const execute=promisify(execFile);
/** Real packaged Core, actual interval, sandboxed command and one local fake-model trigger. */
export async function verifyMonitors({core,node,entry,environment,workspace,dataDir,waitFor,check,modelCalls}){
 const file=join(workspace,"monitor-smoke.log"),before=modelCalls(),ids=[];
 const versionCommand="'"+node.replaceAll("'", "'\\''")+"' --version";
 writeFileSync(file,"packaged-monitor-observation-canary\n",{mode:0o600});
 try{
  const definitions=[
   {name:"Packaged command monitor",schedule:{everySeconds:60},check:{kind:"command",command:versionCommand},condition:{kind:"exit",code:0},onTrigger:{kind:"notify"}},
   {name:"Packaged agent monitor",schedule:{everySeconds:60},check:{kind:"file",path:"monitor-smoke.log"},condition:{kind:"contains",text:"packaged-monitor-observation"},onTrigger:{kind:"run-agent",agent:"build",model:"durable/model",prompt:"MERMAIDE_MONITOR_AGENT: investigate the observation without tools."}},
  ];
  for(const body of definitions){const result=await core.client.call("createMonitor",{body});if(!result.ok)throw Error("Packaged monitor admission failed");ids.push(result.value.id);}
  const sessions=await core.client.call("listMonitors",{});const monitoredSessions=new Set(sessions.ok?sessions.value.monitors.filter(item=>ids.includes(item.id)).map(item=>item.sessionId):[]);
  check(monitoredSessions.size===2&&modelCalls()===before,"packaged monitor admission starts no check or model call before its schedule");
  const done=await waitFor(async()=>{
   const cards=await core.client.call("listAttention",{query:{}});
   if(cards.ok)for(const card of cards.value.attention){if(monitoredSessions.has(card.sessionId)&&card.status==="pending"&&card.kind==="permission"&&card.detail?.args?.command===versionCommand)await core.client.call("answerAttention",{params:{id:card.id},body:{optionId:"allow"}});}
   const list=await core.client.call("listMonitors",{});return list.ok&&ids.every(id=>list.value.monitors.find(item=>item.id===id)?.outcome==="triggered");
  },105000);
  check(Boolean(done),"packaged monitors run their real interval, command check and supervised agent trigger");if(!done)throw Error("Packaged monitors did not finish");
  const result=await core.client.call("listMonitors",{});
  check(result.ok&&result.value.monitors.filter(item=>ids.includes(item.id)).every(item=>item.triggerCount===1&&!item.activeJob),"packaged monitor occurrences settle once without overlap");
  check(modelCalls()===before+1,"packaged command checks use zero models and the agent trigger uses one local fake call");
  const cli=JSON.parse((await execute(node,[entry,"monitors","list","--json","--workspace",workspace,"--data-dir",dataDir],{env:environment,timeout:15000})).stdout);
  check(ids.every(id=>cli.monitors.some(item=>item.id===id&&item.outcome==="triggered"))&&!JSON.stringify(cli).includes("packaged-monitor-observation-canary"),"packaged monitor CLI reads durable status without raw observations");
 }finally{
  const list=await core.client.call("listMonitors",{});if(list.ok)for(const item of list.value.monitors)if(ids.includes(item.id))await core.client.call("removeMonitor",{params:{id:item.id},body:{revision:item.revision}});
  rmSync(file,{force:true});
 }
}
