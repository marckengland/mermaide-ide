import { err,ok,type Result,type CodeReviewCancelled,type CodeReviewRun,type CodeReviewPage,type StartCodeReview,type CodeReviewSettings,type PutCodeReviewSettings,type CodeReviewSourceContent } from "@mermaide/protocol";
import type { EngineError } from "@mermaide/engine";
export interface CodeReviewPort {
 readonly workspaceHash:string;
 start(input:StartCodeReview):Promise<CodeReviewRun>;
 get(id:string):Promise<CodeReviewRun|undefined>;
 list(session?:CodeReviewRun["sessionId"]):Promise<CodeReviewPage>;
 stop(id:string,revision:number):Promise<CodeReviewRun>;
 cancelOperation(id:string,key:string):Promise<CodeReviewCancelled>;
 settings():CodeReviewSettings;
 configure(input:PutCodeReviewSettings):CodeReviewSettings;
 source(id:string,path:string,side:"before"|"after"):Promise<CodeReviewSourceContent>;
}
export async function useCodeReview<T>(port:CodeReviewPort|undefined,hash:string,action:(port:CodeReviewPort)=>T|Promise<T>):Promise<Result<Exclude<T,undefined>,EngineError>> {
 if(!port||port.workspaceHash!==hash)return err({kind:"unavailable",message:"Code review is unavailable for this workspace."});
 try{const value=await action(port);return value===undefined?err({kind:"not_found",message:"No such code review."}):ok(value as Exclude<T,undefined>);}
 catch(error){const code=typeof error==="object"&&error!==null?("code"in error?error.code:"kind"in error?error.kind:null):null;return err({kind:code==="conflict"?"conflict":"invalid_input",message:error instanceof Error?error.message:"Code review failed."});}
}
