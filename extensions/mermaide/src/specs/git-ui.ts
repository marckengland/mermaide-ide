import * as vscode from 'vscode';
import { z } from 'zod';
import { GitWorkflowPlan,GitWorkflowResult,SessionId,SpecList,type PlanGitWorkflow } from '@mermaide/protocol';
import type { CoreCall } from '../chat/store.ts';
import { specTarget } from './tasks.ts';
const SCHEME='mermaide-git-plan';
/** Native-only commands: webviews cannot approve arbitrary Git actions. */
export function registerGitWorkflow(call:CoreCall):vscode.Disposable {
 const documents=new Map<string,string>();let sequence=0;
 const provider=vscode.workspace.registerTextDocumentContentProvider(SCHEME,{provideTextDocumentContent:uri=>documents.get(uri.toString())??''});
 const command=vscode.commands.registerCommand('mermaide.specs.gitWorkflow',async(argument:unknown)=>{
  try{
   let spec=specTarget(argument)?.spec;
   if(!spec){const result=await call('listSpecs',{});if(!result.ok)throw Error(result.error.message);const list=SpecList.parse(result.value);spec=(await vscode.window.showQuickPick(list.specs.map(entry=>({label:entry.id,description:entry.root,spec:{id:entry.id,root:entry.root}})),{placeHolder:vscode.l10n.t("Choose a spec for Git workflow")}))?.spec;}
   if(!spec)return;
   const selected=await vscode.window.showQuickPick([
    {label:vscode.l10n.t("Configure branch-per-spec commits"),action:'configure' as const},
    {label:vscode.l10n.t("Create GitHub Pull Request"),action:'pr' as const,client:'gh' as const},
    {label:vscode.l10n.t("Create GitLab Merge Request"),action:'pr' as const,client:'glab' as const},
    {label:vscode.l10n.t("Push Current Branch"),action:'push' as const},
    {label:vscode.l10n.t("Install Chained Git Hooks"),action:'install-hooks' as const},
    {label:vscode.l10n.t("Restore Previous Git Hooks"),action:'remove-hooks' as const},
    {label:vscode.l10n.t("Configure Hosting Credential"),action:'credential' as const},
   ],{placeHolder:vscode.l10n.t("Review a Git workflow action")});if(!selected)return;
   if(selected.action==='credential'){
    const chosen=await vscode.window.showQuickPick([{label:'GitHub',name:'env:GH_TOKEN'},{label:'GitLab',name:'env:GITLAB_TOKEN'},{label:vscode.l10n.t("Other HTTPS Git host"),name:'env:MERMAIDE_GIT_TOKEN'}],{placeHolder:vscode.l10n.t("Choose a hosting credential")});if(!chosen)return;
    const value=await vscode.window.showInputBox({title:vscode.l10n.t("Set hosting credential"),prompt:vscode.l10n.t("Save or replace {0} in Mermaide secret storage. The value stays hidden.",chosen.name),password:true,ignoreFocusOut:true});if(!value)return;
    const saved=await call('putSecret',{params:{name:chosen.name},body:{value}});if(!saved.ok)throw Error(saved.error.message);
    void vscode.window.showInformationMessage(vscode.l10n.t("Hosting credential saved."));return;
   }
   let settings:Extract<PlanGitWorkflow,{action:'configure'}>['settings']|undefined;
   if(selected.action==='configure'){
    const enabled=await vscode.window.showQuickPick([{label:vscode.l10n.t("Enable branch-per-spec and verified-task commits"),enabled:true},{label:vscode.l10n.t("Disable automated Git workflow"),enabled:false}],{placeHolder:vscode.l10n.t("Local commits require a clean checkout and verified task files")});if(!enabled)return;
    const baseBranch=await vscode.window.showInputBox({title:vscode.l10n.t("Base branch"),prompt:vscode.l10n.t("Enter the existing local base branch"),value:'main',ignoreFocusOut:true});if(!baseBranch)return;
    settings={branchPerSpec:enabled.enabled,commitPerTask:enabled.enabled,baseBranch};
   }
   const session=await call('createSession',{body:{title:vscode.l10n.t("Git workflow: {0}",spec.id),mode:'supervised',type:'vibe'}});if(!session.ok)throw Error(session.error.message);const sessionId=z.object({id:SessionId}).parse(session.value).id;
   const body=selected.action==='configure'?{action:selected.action,spec,sessionId,settings:settings!}:selected.action==='pr'?{action:selected.action,spec,sessionId,client:selected.client!}:{action:selected.action,spec,sessionId};
   const result=await call('planGitWorkflow',{body});if(!result.ok)throw Error(result.error.message);const plan=GitWorkflowPlan.parse(result.value);
   const uri=vscode.Uri.parse(`${SCHEME}:/review-${++sequence}.txt`);documents.set(uri.toString(),plan.description);while(documents.size>20)documents.delete(documents.keys().next().value!);
   await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(uri),{preview:true});
   const approve=vscode.l10n.t("Apply Reviewed Action");
   if(await vscode.window.showWarningMessage(vscode.l10n.t("Apply the displayed Git workflow action?"),{modal:true,detail:vscode.l10n.t("Read the full preview first. This approval applies once to its exact state. Push also requires a Core permission answer.")},approve)!==approve)return;
   const applied=await call('applyGitWorkflow',{body:{id:plan.id,approvalHash:plan.approvalHash,reviewed:true}});if(!applied.ok)throw Error(applied.error.message);
   void vscode.window.showInformationMessage(GitWorkflowResult.parse(applied.value).message);
  }catch(error){void vscode.window.showErrorMessage(vscode.l10n.t("Git workflow failed: {0}",error instanceof Error?error.message:String(error)));}
 });
 return vscode.Disposable.from(provider,command,{dispose:()=>documents.clear()});
}
