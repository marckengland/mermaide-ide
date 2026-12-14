import { createHash } from "node:crypto";
import { join } from "node:path";
import { CodeReviewTarget,type CodeReviewSourceFile,type ReviewFile } from "@mermaide/protocol";
import { diffFile,ReviewGitReader,isBinary } from "@mermaide/snapshot";
import { reviewHash,reviewPath } from "@mermaide/engine";
import type { ReviewSourceFrames } from "@mermaide/storage";
const SHA=/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
export interface CapturedCodeFiles {readonly sourceHash:string;readonly files:ReviewFile[];readonly metadata:CodeReviewSourceFile[];readonly frames:ReviewSourceFrames;readonly skipped:string[];}
export const sourceDigest=(value:Buffer|null):string|null=>value===null?null:createHash("sha256").update(value).digest("hex");
export function captureTextFile(path:string,before:Buffer|null,after:Buffer|null,redact:(text:string)=>string):{file:ReviewFile;metadata:CodeReviewSourceFile;frame:{before:string|null;after:string|null}}|null {
 if(!reviewPath(path)||[before,after].some(bytes=>bytes!==null&&(bytes.length>1048576||isBinary(bytes)||bytes.toString("utf8").includes("\ufffd"))))throw new Error("Review source is binary, unsafe or oversized.");
 const diff=diffFile(path,before,after);if(!diff)return null;if(diff.hunks.some(h=>h.whole))throw new Error("Review source has an opaque or oversized text diff.");
 const sanitize=(value:Buffer|null)=>{if(value===null)return null;const original=value.toString("utf8"),safe=redact(original);if(safe.split("\n").length!==original.split("\n").length)throw new Error("Redaction changed source line anchors; review this source manually.");return safe;};
 const frame={before:sanitize(before),after:sanitize(after)},oldLines=frame.before?.split("\n")??[],newLines=frame.after?.split("\n")??[];
 const file:ReviewFile={...diff,hunks:diff.hunks.map(h=>{let old=h.oldStart,current=h.newStart;return{...h,lines:h.lines.map(line=>{const prefix=line[0];if(prefix==="\\")return line;const safe=prefix==="-"?oldLines[old-1]:newLines[current-1];if(safe===undefined)throw new Error("Source line anchors are unavailable.");if(prefix!=="+")old++;if(prefix!=="-")current++;return prefix+safe;})};})};
 return{file,metadata:{path,status:file.status,beforeHash:sourceDigest(before),afterHash:sourceDigest(after),beforeLines:before===null?0:oldLines.length,afterLines:after===null?0:newLines.length},frame};
}
/** Local, admitted Git objects only. No fetch, checkout, external diff or source mutation. */
export async function captureGitReview(input:{workspace:string;target:Exclude<CodeReviewTarget,{kind:"session"}>;allowed:(absolute:string)=>boolean;redact:(text:string)=>string;signal:AbortSignal}):Promise<CapturedCodeFiles> {
 const target=CodeReviewTarget.parse(input.target);if(target.kind==="session")throw new Error("Use checkpoint capture for session reviews.");
 const git=new ReviewGitReader(input.workspace,input.allowed),run=async(args:readonly string[],expectedCodes?:readonly number[])=>{input.signal.throwIfAborted();const value=await git.run(args,undefined,expectedCodes?{expectedCodes}:{});input.signal.throwIfAborted();return value;};
 const resolve=async(ref:string,optional=false)=>{const result=await run(["rev-parse","--verify","--end-of-options",ref+"^{commit}"],optional?[128]:undefined);if(result.code!==0)return null;const oid=result.stdout.trim();if(!SHA.test(oid))throw new Error("Git returned an invalid commit ID.");return oid;};
 const refs=async()=>target.kind==="staged"?{base:await resolve("HEAD",true),head:null}:{base:await resolve(target.base),head:await resolve(target.kind==="pr"?`refs/pull/${target.number}/head`:target.head)};
 const captured=await refs(),args=["diff","--raw","--abbrev=64","--no-renames","--no-ext-diff","--no-textconv","-z",...(target.kind==="staged"?["--cached"]:[captured.base!,captured.head!]),"--"],raw=(await run(args)).stdout,entries=raw.split("\0").filter(Boolean);
 if(entries.length%2||entries.length>400)throw new Error("Git review exceeds its file limit or has unsupported metadata.");
 const files:ReviewFile[]=[],metadata:CodeReviewSourceFile[]=[],frames:Record<string,{before:string|null;after:string|null}>={},skipped:string[]=[];
 const blob=async(oid:string):Promise<Buffer|null>=>{if(/^0+$/.test(oid))return null;const size=Number((await run(["cat-file","-s",oid])).stdout.trim());if(!Number.isSafeInteger(size)||size>1048576)throw new Error("Git blob exceeds the review limit.");return Buffer.from((await run(["cat-file","blob",oid])).stdout,"utf8");};
 for(let i=0;i<entries.length;i+=2){const path=entries[i+1]!,match=/^:(\d{6}) (\d{6}) ([a-f0-9]{40}|[a-f0-9]{64}) ([a-f0-9]{40}|[a-f0-9]{64}) ([AMDTU])$/.exec(entries[i]!);
  if(!match||!reviewPath(path))throw new Error("Git returned an unsupported review path or file type.");
  if(!input.allowed(join(input.workspace,path))||![match[1],match[2]].every(mode=>["000000","100644","100755"].includes(mode!))||match[5]==="U"){skipped.push(path);continue;}
  try{const before=await blob(match[3]!),after=await blob(match[4]!),value=captureTextFile(path,before,after,input.redact);if(value){files.push(value.file);metadata.push(value.metadata);frames[path]=value.frame;}else if(match[1]!==match[2])skipped.push(path);}
  catch{skipped.push(path);}
 }
 const after=await refs();if(JSON.stringify(captured)!==JSON.stringify(after)||(await run(args)).stdout!==raw)throw new Error("Git source changed during review capture; retry with a fresh source.");
 if(Buffer.byteLength(JSON.stringify(frames))>2*1024*1024)throw new Error("Review source exceeds 2 MiB.");
 return{sourceHash:reviewHash({target,commits:captured,raw,metadata}),files,metadata,frames,skipped};
}
