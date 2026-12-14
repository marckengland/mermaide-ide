import{createHash,randomUUID}from"node:crypto";
import{BoardSnapshot}from"@mermaide/protocol";
import type{BoardPort}from"@mermaide/server";
import type{CrewRuntime}from"./runtime.ts";
/** Cached Crew inventory cannot delay or replace native work. */
export function withCrewBoard(base:BoardPort|undefined,crew:CrewRuntime):BoardPort{
 const epoch=randomUUID();let revision=0,previous="";const empty={epoch,revision:0,cards:[],candidates:[],problem:"Native task worktrees are unavailable."};
 const combine=(snapshot:BoardSnapshot)=>{const cards=crew.cards().filter(card=>!snapshot.cards.some(native=>native.id===card.id)).slice(0,Math.max(0,1000-snapshot.cards.length)),status=crew.status(),digest=createHash("sha256").update(JSON.stringify([snapshot.epoch,snapshot.revision,cards,status])).digest("hex");if(digest!==previous){previous=digest;revision++;}return BoardSnapshot.parse({...snapshot,epoch,revision,cards:[...snapshot.cards,...cards],crew:status});};
 return{snapshot:async()=>combine(base?await base.snapshot():empty),queue:async input=>{if(!base)throw Error("Native task worktrees are unavailable.");return combine(await base.queue(input));},stop:async(id,key)=>{if(!base)throw Error("Native task worktrees are unavailable.");return combine(await base.stop(id,key));}};
}
