import {lessonsReply,verifyLessons} from "./lessons-smoke.mjs";
import {Session,Turn,RoleConfig,MemoryList,createClient} from "@mermaide/protocol";
import {requestAttachCredentials} from "../../core/packages/cli/src/attach-broker.ts";
import {readRunFile,runFilePath,workspaceHash} from "../../core/packages/cli/src/runfile.ts";
const content="Prefer TypeScript in the memory smoke.";
const observations=[];
export function memoryReply(raw){
 const lesson=lessonsReply(raw);if(lesson)return lesson;
 let body;try{body=JSON.parse(raw);}catch{return;}
 const message=body.messages?.filter(item=>item.role==="user").at(-1),last=typeof message?.content==="string"?message.content:JSON.stringify(message?.content??"");
 const reply=text=>({delta:{role:"assistant",content:text},finish:"stop"});
 if(last.includes("MERMAIDE_MEMORY_DRAFT"))return reply(JSON.stringify({content,evidence:["The source user explicitly stated a TypeScript preference."],strength:0.9}));
 if(last.startsWith("MERMAIDE_MEMORY_SOURCE"))return reply("Understood the TypeScript preference.");
 if(last.startsWith("MERMAIDE_MEMORY_USE")||last.startsWith("MERMAIDE_MEMORY_AFTER_DELETE")){observations.push({last,hasMemory:raw.includes(content)});return reply("Memory boundary checked.");}
}
/** Real panel and Core. The provider is the existing isolated loopback fixture. */
export async function verifyMemory({workbench,workspace,dataDir,check,waitFor,runCommand,connectWebview,modelCalls}){
 const run=readRunFile(runFilePath(dataDir,workspaceHash(workspace)));if(!run)throw Error("Memory smoke has no owning Core.");
 const attached=await requestAttachCredentials({dataDir,run}),client=createClient({baseUrl:`http://127.0.0.1:${attached.run.port}`,token:attached.token});
 const call=async(route,request={})=>{const reply=await client.call(route,request);if(!reply.ok)throw Error(reply.error.message);return reply.value;};
 const original=MemoryList.parse(await call("listMemory")),roles=RoleConfig.parse(await call("getRoles")),before=modelCalls();let panel;const owned=[];observations.splice(0);
 const turn=async(sessionId,prompt)=>{const submitted=Turn.parse(await call("createTurn",{params:{id:sessionId},body:{prompt}}));if(!await waitFor(async()=>Turn.parse(await call("getTurn",{params:{id:submitted.id}})).state==="completed",30000))throw Error("Memory fixture turn did not complete.");return submitted;};
 const button=label=>'[...document.querySelectorAll("button")].find(button=>button.textContent.trim()==='+JSON.stringify(label)+')';
 const click=async label=>{if(!await waitFor(()=>panel.evaluate(`Boolean(${button(label)}&&!${button(label)}.disabled)`),15000))throw Error("Memory control is not ready: "+label);await panel.evaluate(`${button(label)}.click()`);};
 const fill=async(label,value)=>{await panel.evaluate(`(()=>{const input=[...document.querySelectorAll("textarea")].find(node=>node.getAttribute("aria-label")===${JSON.stringify(label)});if(!input)throw Error('Memory field missing');Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(input,${JSON.stringify(value)});input.dispatchEvent(new Event('input',{bubbles:true}));})()`);};
 try{
  await call("putRoles",{body:{roles:{...roles.roles,cheap:["fake/model-1"]}}});
  const session=Session.parse(await call("createSession",{body:{title:"Packaged memory source",mode:"autopilot",model:"fake/model-1"}}));await turn(session.id,"MERMAIDE_MEMORY_SOURCE: I prefer TypeScript for tooling.");
  await runCommand(workbench,"Mermaide: Open Memory");panel=await waitFor(()=>connectWebview(workbench.port,"Mermaide Memory"),30000);check(Boolean(panel),"packaged Memory command opens the native editor");if(!panel)throw Error("Memory editor did not open.");
  if(!await waitFor(()=>panel.evaluate('Boolean(document.querySelector(".memory"))'),15000))throw Error("Memory panel did not load.");
  check(modelCalls()===before+1,"packaged Memory inspection makes zero additional model calls");
  await panel.evaluate('document.querySelector("input[type=checkbox]").click()');await click("Save memory settings");
  if(!await waitFor(async()=>MemoryList.parse(await call("listMemory")).settings.enabled,15000))throw Error("Memory settings were not saved.");
  await panel.evaluate(`(()=>{const kind=document.querySelector('select[aria-label="Kind"]');kind.value='preference';kind.dispatchEvent(new Event('change',{bubbles:true}));const source=document.querySelector('select[aria-label="Source session"]');source.value=${JSON.stringify(session.id)};source.dispatchEvent(new Event('change',{bubbles:true}));})()`);
  await fill("Draft instruction","MERMAIDE_MEMORY_DRAFT: propose the explicit TypeScript preference.");await click("Create model draft");
  const proposed=await waitFor(async()=>MemoryList.parse(await call("listMemory")).entries.find(entry=>entry.draft?.content===content),30000);if(!proposed)throw Error("Memory model draft was not saved.");owned.push(proposed.id);
  check(proposed.status==="proposed"&&modelCalls()===before+2,"packaged cheap-model draft remains inactive until explicit review");
  await turn(session.id,"MERMAIDE_MEMORY_USE_PENDING: inspect the memory boundary.");check(observations.at(-1)?.hasMemory===false,"packaged pending memory stays out of an actual provider request");
  await click("Approve memory");if(!await waitFor(async()=>MemoryList.parse(await call("listMemory")).entries.find(entry=>entry.id===proposed.id)?.status==="approved",15000))throw Error("Memory approval did not settle.");
  check(modelCalls()===before+3,"packaged Memory approval makes zero additional model calls");
  await turn(session.id,"MERMAIDE_MEMORY_USE_APPROVED: apply the reviewed preference.");check(observations.at(-1)?.hasMemory===true,"packaged approved memory reaches the next provider request");
  await fill("Memory text","Prefer TypeScript after an explicit edit.");await click("Save changes");if(!await waitFor(async()=>MemoryList.parse(await call("listMemory")).entries.find(entry=>entry.id===proposed.id)?.status==="proposed",15000))throw Error("Memory edit did not revoke approval.");await click("Reject proposal");if(!await waitFor(async()=>MemoryList.parse(await call("listMemory")).entries.find(entry=>entry.id===proposed.id)?.status==="rejected",15000))throw Error("Memory rejection did not settle.");await click("Delete memory");
  if(!await waitFor(async()=>!MemoryList.parse(await call("listMemory")).entries.some(entry=>entry.id===proposed.id),15000))throw Error("Memory deletion did not settle.");
  await turn(session.id,"MERMAIDE_MEMORY_AFTER_DELETE: inspect the boundary again.");check(observations.at(-1)?.hasMemory===false,"packaged edited, rejected and deleted memory is not injected");check(modelCalls()===before+5,"packaged Memory uses four explicit primary turns and one local draft; editor actions make no model calls");
  await verifyLessons({call,turn,session,panel,click,fill,check,waitFor,modelCalls,owned});
 }finally{
  try{const current=MemoryList.parse(await call("listMemory"));for(const entry of current.entries)if(owned.includes(entry.id))await call("removeMemory",{params:{id:entry.id},body:{revision:entry.revision,digest:entry.digest}});await call("putMemorySettings",{body:original.settings});await call("putRoles",{body:{roles:roles.roles}});}finally{panel?.close();}
 }
}
