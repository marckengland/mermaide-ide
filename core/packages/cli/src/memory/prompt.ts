import {createHash} from "node:crypto";
import type {PromptContributor} from "@mermaide/engine";
import type {MemoryStore} from "./store.ts";
/** Recall is read-only. Previewing a prompt never approves or applies an entry. */
export function memoryContributor(store:MemoryStore):PromptContributor{
 return {sections:input=>{
  const recall=store.recall([input.prompt,...input.files].join("\n"));
  const memory={enabled:recall.enabled,usedBytes:recall.bytes,limitBytes:recall.limit,entries:recall.entries.length};
  const memoryIdentity=createHash("sha256").update(JSON.stringify([memory,recall.entries.map(entry=>[entry.id,entry.digest]),recall.text])).digest("hex");
  return {memory,memoryIdentity,...(input.turnId?{memoryApplied:()=>store.applied(input.sessionId,input.turnId!,recall.entries.map(entry=>({id:entry.id,digest:entry.digest})))}:{}),sections:recall.text?[{id:"reviewed-memory",slot:"memory",label:"Reviewed memory",text:recall.text,stable:false}]:[]};
 }};
}
