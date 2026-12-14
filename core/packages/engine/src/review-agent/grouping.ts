import { createHash } from "node:crypto";
import { ReviewFile, type ReviewHunk } from "@mermaide/protocol";
export interface ReviewGroup { readonly id:string;readonly files:ReviewFile[];readonly changedLines:number; }
export const reviewHash=(value:unknown):string=>createHash("sha256").update(JSON.stringify(value)).digest("hex");
export function reviewPath(path:string):boolean { return path.length>0&&path.length<=2000&&!path.includes("\\")&&!path.startsWith("/")&&!/[\x00-\x1f\x7f]/.test(path)&&path.split("/").every(part=>part!==""&&part!=="."&&part!==".."&&part.toLowerCase()!==".git"&&!part.includes(":")); }
export function selectReviewModels(chain:readonly string[],authors:readonly string[],unknownAuthors=authors.length===0):string[] {
 const eligible=[...new Set(chain)].filter(model=>!authors.includes(model));
 if(!unknownAuthors){if(!eligible.length)throw new Error("Configure an independent review-role model distinct from every author model.");return eligible.slice(0,1);}
 if(eligible.length<2)throw new Error("Unknown authorship requires two distinct review-role models.");return eligible.slice(0,2);
}
/** Keep exact changed-line coverage. Context can repeat, changed lines cannot. */
function chunks(hunk:ReviewHunk,limit:number):ReviewHunk[] {
 if(hunk.whole)throw new Error("Opaque whole-file changes cannot establish textual review coverage.");
 const result:ReviewHunk[]=[];let old=hunk.oldStart,newLine=hunk.newStart,oldStart=old,newStart=newLine,lines:string[]=[],changed=0,oldCount=0,newCount=0;
 const flush=()=>{if(!lines.length)return;result.push({...hunk,id:"h_"+reviewHash({oldStart,newStart,lines}).slice(0,20),oldStart,oldLines:oldCount,newStart,newLines:newCount,lines});lines=[];changed=0;oldCount=0;newCount=0;oldStart=old;newStart=newLine;};
 for(const line of hunk.lines){const prefix=line[0];if(!["+","-"," ","\\"].includes(prefix??""))throw new Error("Invalid diff line.");if((prefix==="+"||prefix==="-")&&changed===limit)flush();lines.push(line);if(prefix!=="\\"){if(prefix!=="+"){old++;oldCount++;}if(prefix!=="-"){newLine++;newCount++;}if(prefix!==" ")changed++;}}
 flush();return result;
}
export function groupReviewFiles(input:readonly ReviewFile[],options:{readonly communities?:Readonly<Record<string,string>>}={}):ReviewGroup[] {
 if(input.length>200)throw new Error("Review exceeds 200 files; narrow the source.");
 const files=input.map(file=>ReviewFile.parse(file)),seen=new Set<string>();
 for(const file of files){if(!reviewPath(file.path))throw new Error("Unsafe review path.");if(seen.has(file.path))throw new Error("Duplicate review path.");seen.add(file.path);if(file.binary)throw new Error("Binary changes cannot establish textual review coverage.");}
 const key=(path:string)=>options.communities?.[path]??(path.includes("/")?path.slice(0,path.lastIndexOf("/")):".");
 files.sort((a,b)=>key(a.path).localeCompare(key(b.path))||a.path.localeCompare(b.path));
 const groups:ReviewGroup[]=[];let current:ReviewFile[]=[],count=0,bucket:string|undefined;
 const flush=()=>{if(!current.length)return;groups.push({id:reviewHash(current),files:current,changedLines:count});current=[];count=0;};
 for(const file of files){if(bucket!==key(file.path)){flush();bucket=key(file.path);}for(const hunk of [...file.hunks].sort((a,b)=>a.newStart-b.newStart||a.oldStart-b.oldStart)){for(const chunk of chunks(hunk,1500)){
  const size=chunk.lines.filter(line=>line.startsWith("+")||line.startsWith("-")).length;if(count+size>1500)flush();let target=current.find(row=>row.path===file.path);if(!target){target={...file,hunks:[],additions:0,deletions:0};current.push(target);}target.hunks.push(chunk);target.additions+=chunk.lines.filter(line=>line.startsWith("+")).length;target.deletions+=chunk.lines.filter(line=>line.startsWith("-")).length;count+=size;
 }}}
 flush();if(groups.length>64||Buffer.byteLength(JSON.stringify(groups))>2*1024*1024)throw new Error("Review exceeds the bounded group/context limit; narrow the source.");return groups;
}
