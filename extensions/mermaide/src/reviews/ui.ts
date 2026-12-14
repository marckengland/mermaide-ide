import * as vscode from "vscode";
import { z } from "zod";
import { CodeReviewId,CodeReviewRun,CodeReviewSourceContent } from "@mermaide/protocol";
import type { CoreCall } from "../chat/store.ts";
import type { PanelSpec } from "../webviews/panels.ts";
import { commentPlan } from "./comments.ts";
const Open=z.object({type:z.literal("review.open"),id:CodeReviewId,finding:z.string().regex(/^[a-f0-9]{64}$/)}).strict();
export function reviewPresentation(call:CoreCall) {
 const controller=vscode.comments.createCommentController("mermaide.code-review",vscode.l10n.t("Mermaide Code Review"));
 const frames=new Map<string,string>();let threads:vscode.CommentThread[]=[],active:string|undefined,generation=0,disposed=false,checking=false;
 const clear=()=>{generation++;threads.forEach(thread=>thread.dispose());threads=[];frames.clear();active=undefined;};
 const provider=vscode.workspace.registerTextDocumentContentProvider("mermaide-code-review",{provideTextDocumentContent:uri=>frames.get(uri.toString())??vscode.l10n.t("This captured review source is no longer current. Run a fresh review.")});
 const changes=vscode.workspace.onDidChangeTextDocument(event=>{if(event.document.uri.scheme==="file")clear();});
 const watcher=vscode.workspace.createFileSystemWatcher("**/*");const fileEvents=[watcher.onDidChange(clear),watcher.onDidCreate(clear),watcher.onDidDelete(clear)];
 const timer=setInterval(()=>{const id=active,mine=generation;if(!id||disposed||checking)return;checking=true;void call("getCodeReview",{params:{id}}).then(result=>{if(active!==id||mine!==generation)return;const parsed=result.ok?CodeReviewRun.safeParse(result.value):undefined;if(!parsed?.success||parsed.data.state!=="completed")clear();}).catch(()=>{if(mine===generation)clear();}).finally(()=>{checking=false;});},3000);
 async function open(id:string,findingId:string) {
  clear();const mine=generation,reply=await call("getCodeReview",{params:{id}});if(!reply.ok)throw new Error(reply.error.message);const run=CodeReviewRun.parse(reply.value);
  const finding=run.findings.find(f=>f.id===findingId&&f.status==="confirmed");if(!finding||run.state!=="completed")throw new Error(vscode.l10n.t("Only confirmed findings from a current completed review can open native comments."));
  const sides=["before","after"] as const;
  const captured=await Promise.all(sides.map(async side=>{const response=await call("getCodeReviewSource",{params:{id},query:{path:finding.path,side}});if(!response.ok)throw new Error(response.error.message);const value=CodeReviewSourceContent.parse(response.value);if(value.path!==finding.path||value.side!==side||value.sourceHash!==run.sourceHash)throw new Error("Captured diff identity changed.");return value;}));
  const fresh=await call("getCodeReview",{params:{id}});if(!fresh.ok||CodeReviewRun.parse(fresh.value).state!=="completed"||mine!==generation||disposed)return;
  const selected=captured.find(source=>source.side===finding.side)!;
  const plan=commentPlan({...run,findings:[finding]},()=>selected.content);if(!plan.length)throw new Error("The captured comment line is unavailable.");
  const uris=captured.map(source=>{const uri=vscode.Uri.from({scheme:"mermaide-code-review",authority:id,path:`/${source.side}/${source.path}`,query:source.sourceHash});frames.set(uri.toString(),source.content);return uri;});active=id;
  await Promise.all(uris.map(uri=>vscode.workspace.openTextDocument(uri)));if(mine!==generation||disposed)return;
  const uri=uris[finding.side==="before"?0:1]!;
  for(const entry of plan){const range=new vscode.Range(entry.line,0,entry.line,0),thread=controller.createCommentThread(uri,range,[{body:entry.body,mode:vscode.CommentMode.Preview,author:{name:`Mermaide (${entry.author})`}}]);thread.canReply=false;thread.label=vscode.l10n.t("Independent review · captured {0}",entry.side);thread.collapsibleState=vscode.CommentThreadCollapsibleState.Expanded;threads.push(thread);}
  await vscode.commands.executeCommand("vscode.diff",uris[0],uris[1],vscode.l10n.t("{0} (independent review)",finding.path),{preview:true,selection:new vscode.Range(plan[0]!.line,0,plan[0]!.line,0)});
 }
 const spec:PanelSpec={entry:"reviews",viewType:"mermaide.reviews",title:vscode.l10n.t("Mermaide Code Reviews"),grant:{routes:new Set(["listCodeReviews","startCodeReview","getCodeReview","stopCodeReview","getCodeReviewSettings","putCodeReviewSettings","listSessions"])},onMessage:(_webview,message)=>{const parsed=Open.safeParse(message);if(!parsed.success)return false;void open(parsed.data.id,parsed.data.finding).catch(error=>vscode.window.showErrorMessage(error instanceof Error?error.message:"Code review could not be opened."));return true;}};
 return {spec,dispose:()=>{disposed=true;clearInterval(timer);clear();provider.dispose();controller.dispose();changes.dispose();fileEvents.forEach(event=>event.dispose());watcher.dispose();}};
}
