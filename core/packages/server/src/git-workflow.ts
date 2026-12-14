import { err,ok,type Result,type PlanGitWorkflow,type GitWorkflowPlan,type ApplyGitWorkflow,type GitWorkflowResult,type RunGitHook,type GitHookResult } from '@mermaide/protocol';
import type { EngineError } from '@mermaide/engine';
export interface GitWorkflowPort {
 readonly workspaceHash:string;
 plan(input:PlanGitWorkflow):Promise<GitWorkflowPlan>;
 apply(input:ApplyGitWorkflow):Promise<GitWorkflowResult>;
 hook(input:RunGitHook):Promise<GitHookResult>;
}
export async function useGitWorkflow<T>(port:GitWorkflowPort|undefined,workspaceHash:string,action:(port:GitWorkflowPort)=>Promise<T>):Promise<Result<T,EngineError>>{
 if(!port||port.workspaceHash!==workspaceHash)return err({kind:'unavailable',message:'Git workflow is unavailable for this workspace.'});
 try{return ok(await action(port));}catch(error){return err({kind:'invalid_input',message:error instanceof Error?error.message:'Git workflow failed.'});}
}
