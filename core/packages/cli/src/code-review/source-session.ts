import { constants } from "node:fs";
import { lstat,open,realpath } from "node:fs/promises";
import { dirname,join } from "node:path";
import { ModelRef,type CodeReviewTarget,type CodeReviewSourceFile,type ReviewFile } from "@mermaide/protocol";
import { reviewHash,reviewPath,type Engine } from "@mermaide/engine";
import type { Snapshot } from "@mermaide/snapshot";
import type { TurnStore } from "@mermaide/storage";
import { captureTextFile,sourceDigest,type CapturedCodeFiles } from "./source-git.ts";
const absent=(error:unknown)=>error instanceof Error&&"code"in error&&error.code==="ENOENT";
/** Bounded descriptor read; refuse linked parents, devices, growth and replacement races. */
export async function readReviewBytes(workspace:string,relative:string,allowed:(absolute:string)=>boolean):Promise<Buffer|null> {
 const file=join(workspace,relative);if(!reviewPath(relative)||!allowed(file)||await realpath(workspace)!==workspace)throw new Error("Source path is not admitted.");
 let initial;try{initial=await lstat(file);}catch(error){if(!absent(error))throw error;let parent=dirname(file);while(parent!==workspace){try{await lstat(parent);break;}catch(e){if(!absent(e))throw e;parent=dirname(parent);}}if(await realpath(parent)!==parent)throw new Error("Deleted source has a linked parent.");return null;}
 if(!initial.isFile()||initial.isSymbolicLink()||initial.size>1048576||await realpath(file)!==file)throw new Error("Source must be a contained regular file within 1 MiB.");
 const handle=await open(file,constants.O_RDONLY|(constants.O_NOFOLLOW??0)|(constants.O_NONBLOCK??0));
 try{const before=await handle.stat();if(!before.isFile()||before.ino!==initial.ino||before.dev!==initial.dev||before.size>1048576)throw new Error("Source changed during admission.");const buffer=Buffer.alloc(1048577);let offset=0;while(offset<buffer.length){const read=await handle.read(buffer,offset,buffer.length-offset,offset);if(!read.bytesRead)break;offset+=read.bytesRead;}const after=await handle.stat(),current=await lstat(file);if(offset>1048576||before.size!==after.size||before.mtimeMs!==after.mtimeMs||current.ino!==before.ino||current.dev!==before.dev||!current.isFile()||current.isSymbolicLink()||await realpath(file)!==file||!allowed(file))throw new Error("Source changed during capture.");return buffer.subarray(0,offset);}
 finally{await handle.close();}
}
export async function captureSessionReview(input:{workspace:string;engine:Engine;turns:TurnStore;snapshot:Snapshot|undefined;target:Extract<CodeReviewTarget,{kind:"session"}>;allowed:(absolute:string)=>boolean;redact:(value:string)=>string;signal:AbortSignal}):Promise<CapturedCodeFiles&{authors:string[];unknownAuthors:boolean}> {
 const owner=input.engine.getSession(input.target.sessionId);if(!owner.ok)throw new Error("No such source session in this workspace.");
 const all=input.turns.listTurns(input.target.sessionId).filter(turn=>turn.revertedBy===null),turns=input.target.turnId?all.filter(turn=>turn.id===input.target.turnId):all;
 if(input.target.turnId&&!turns.length)throw new Error("The review turn does not belong to the selected session.");
 if(turns.some(turn=>!["completed","awaiting_review","failed","interrupted"].includes(turn.state)))throw new Error("Wait for the source turns to stop before reviewing changes.");
 const earliest=new Map<string,typeof turns[number]>(),authors=new Set<string>(),bindings:unknown[]=[];
 let unknownAuthors=false;
 const recordAuthor=(turn:typeof turns[number])=>{const value=input.engine.turns.get(turn.id);if(!value.ok){unknownAuthors=true;return;}const models=[...(value.value.routing??[]).map(row=>row.model),value.value.model].filter((model):model is string=>typeof model==="string");if(!models.length)unknownAuthors=true;for(const model of models){if(!ModelRef.safeParse(model).success||model.startsWith("external/"))unknownAuthors=true;else authors.add(model);}};
 for(const turn of turns){const paths=input.engine.editedFiles(turn.id);if(!paths.length)continue;recordAuthor(turn);const calls=new Set(input.turns.toolCallsForTurn(turn.id).map(call=>call.id));for(const child of input.engine.listSessions().filter(session=>session.parent?.sessionId===input.target.sessionId&&calls.has(session.parent.toolCallId))){for(const childTurn of input.turns.listTurns(child.id))if(input.engine.editedFiles(childTurn.id).length)recordAuthor(childTurn);}const checkpoint=input.turns.getCheckpoint(turn.id);bindings.push([turn.id,checkpoint?.tree??null]);for(const path of paths)if(!earliest.has(path))earliest.set(path,turn);}
 if(earliest.size>200)throw new Error("Review exceeds 200 source files; select a smaller turn.");
 const files:ReviewFile[]=[],metadata:CodeReviewSourceFile[]=[],frames:Record<string,{before:string|null;after:string|null}>={},skipped:string[]=[],checked:unknown[]=[];
 for(const [path,turn]of [...earliest].sort(([a],[b])=>a.localeCompare(b))){input.signal.throwIfAborted();const checkpoint=input.turns.getCheckpoint(turn.id);if(!reviewPath(path)||!input.allowed(join(input.workspace,path))||!checkpoint||!input.snapshot){skipped.push(path);continue;}
  try{if((await input.snapshot.excluded(checkpoint.tree,[path])).has(path)){skipped.push(path);continue;}const after=await readReviewBytes(input.workspace,path,input.allowed),before=await input.snapshot.show(checkpoint.tree,path);if(before&&!['100644','100755'].includes(before.mode))throw new Error("Unsupported source file type.");const value=captureTextFile(path,before?.data??null,after,input.redact);checked.push([path,sourceDigest(before?.data??null),sourceDigest(after)]);if(value){files.push(value.file);metadata.push(value.metadata);frames[path]=value.frame;}}
  catch{skipped.push(path);}
 }
 input.signal.throwIfAborted();if(Buffer.byteLength(JSON.stringify(frames))>2*1024*1024)throw new Error("Review source exceeds 2 MiB.");
 return{sourceHash:reviewHash({target:input.target,bindings,checked,skipped,authors:[...authors].sort(),unknownAuthors}),files,metadata,frames,skipped,authors:[...authors].sort(),unknownAuthors};
}
