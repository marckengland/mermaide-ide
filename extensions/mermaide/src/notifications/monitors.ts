import {MonitorEvent,type EventEnvelope,type SessionId} from "@mermaide/protocol";
import * as vscode from "vscode";
/** Notifications carry no checked content or commands, and navigation never grants permission. */
export function createMonitorNotifications(open:(id:SessionId)=>Promise<void>,clock:()=>number=Date.now){
 const since=clock(),seen=new Set<string>();
 return async(event:EventEnvelope)=>{
  if(event.type!=="monitor.attention"||!vscode.workspace.getConfiguration("mermaide.notifications").get<boolean>("enabled",true))return;
  const at=Date.parse(event.at);if(!Number.isFinite(at)||at<since)return;
  const parsed=MonitorEvent.safeParse(event.data);if(!parsed.success)return;
  const key=parsed.data.runId+":"+parsed.data.reason;if(seen.has(key))return;seen.add(key);if(seen.size>1000)seen.delete(seen.values().next().value!);
  try{const label=vscode.l10n.t("Open monitor session");const answer=await vscode.window.showWarningMessage(vscode.l10n.t("A monitor needs your attention."),label);if(answer===label)await open(parsed.data.sessionId);}catch{/* Durable monitor status remains available through the CLI. */}
 };
}
