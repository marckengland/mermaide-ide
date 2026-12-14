import { CodeReviewResponse,CodeReviewVerification,type CodeReviewCandidate,type CodeReviewVerification as Verification } from "@mermaide/protocol";
import type { ReviewGroup } from "./grouping.ts";
export interface ReviewWitness {readonly content:string;readonly hash:string;}
export type EvidenceReader=(path:string,side:"before"|"after")=>Promise<ReviewWitness|undefined>;
export function reviewFindings(group:ReviewGroup,text:string):{summary:string;findings:CodeReviewCandidate[]} {
 if(Buffer.byteLength(text)>256*1024)throw new Error("Review response exceeds its size limit.");
 const response=CodeReviewResponse.parse(JSON.parse(text));
 for(const finding of response.findings){const file=group.files.find(file=>file.path===finding.path);if(!file)throw new Error("Finding path is outside its review group.");let anchored=false;
  for(const hunk of file.hunks){let old=hunk.oldStart,current=hunk.newStart;for(const line of hunk.lines){const prefix=line[0];if(prefix==="\\")continue;if(finding.side==="before"&&prefix!=="+"&&old===finding.line||finding.side==="after"&&prefix!=="-"&&current===finding.line)anchored=true;if(prefix!=="+")old++;if(prefix!=="-")current++;}}
  if(!anchored)throw new Error("Finding line is outside its captured diff anchors.");
 }
 return response;
}
/** A verifier assertion needs checked distinct source and sink locations. No generated code executes. */
export async function verifyReviewTrace(raw:unknown,read:EvidenceReader):Promise<{valid:boolean;verification:Verification;evidenceHashes:{path:string;side:"before"|"after";hash:string}[]}> {
 const verification=CodeReviewVerification.parse(raw),evidenceHashes:{path:string;side:"before"|"after";hash:string}[]=[];
 if(!verification.reproduced||verification.trace.length<2)return{valid:false,verification,evidenceHashes};
 const anchors=new Set<string>();
 for(const anchor of verification.trace){const source=await read(anchor.path,anchor.side);const line=source?.content.split(/\r?\n/)[anchor.line-1];if(!source||!line||!line.includes(anchor.quote)||anchor.quote.includes("\n")||anchor.quote.includes("\r"))return{valid:false,verification,evidenceHashes:[]};anchors.add(JSON.stringify([anchor.path,anchor.side,anchor.line]));if(!evidenceHashes.some(value=>value.path===anchor.path&&value.side===anchor.side))evidenceHashes.push({path:anchor.path,side:anchor.side,hash:source.hash});}
 return{valid:anchors.size>=2,verification,evidenceHashes};
}
