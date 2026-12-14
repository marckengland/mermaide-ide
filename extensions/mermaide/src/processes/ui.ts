import * as vscode from "vscode";
import type { ProcessInfo } from "@mermaide/protocol";
import { type ProcessNode, ProcessesModel } from "./model.ts";

export const PROCESSES_VIEW = "mermaide.processes";
type T = (message: string, ...args: (string | number)[]) => string;
export interface ProcessesUiOptions { readonly model: ProcessesModel; readonly t: T; readonly log: (message: string) => void }
const stateLabel = (t: T, state: ProcessInfo["state"]): string => { switch (state) { case "running": return t("Running"); case "exited": return t("Exited"); case "stopped": return t("Stopped"); case "timed_out": return t("Timed Out"); case "failed": return t("Failed"); } };
const elapsed = (process: ProcessInfo) => { const seconds = Math.max(0, Math.floor(((process.endedAt ? Date.parse(process.endedAt) : Date.now()) - Date.parse(process.startedAt)) / 1000)); return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`; };

export function registerProcesses(options: ProcessesUiOptions): vscode.Disposable {
  const { model, t } = options, changed = new vscode.EventEmitter<ProcessNode | undefined>();
  const tree = vscode.window.createTreeView<ProcessNode>(PROCESSES_VIEW, { treeDataProvider: {
    onDidChangeTreeData: changed.event, getChildren: (node) => node ? [] : model.roots(),
    getTreeItem(node) {
      if (node.kind === "message") { const item = new vscode.TreeItem(node.message); item.iconPath = new vscode.ThemeIcon("warning"); return item; }
      const process = node.process, item = new vscode.TreeItem(process.command);
      item.id = process.id; item.description = `${stateLabel(t, process.state)} · PID ${process.pid} · ${elapsed(process)}${process.ports.length ? ` · :${process.ports.join(", :")}` : ""}${process.keep ? ` · ${t("Keep")}` : ""}`;
      item.tooltip = `${t("Session: {0}", process.sessionId)}\n${process.cwd}\n${process.command}\n${process.outputTail}`;
      item.iconPath = new vscode.ThemeIcon(process.state === "running" ? "terminal" : process.state === "exited" ? "pass" : "debug-stop");
      item.contextValue = `mermaideProcess.${process.state}${process.keep ? ".kept" : ""}`;
      item.accessibilityInformation = { label: `${process.command}, ${item.description}` };
      item.command = { command: "mermaide.processes.openOutput", title: t("Open Output"), arguments: [node] }; return item;
    },
  } });
  const output = vscode.window.createOutputChannel(t("Mermaide Processes")); let opened: string | undefined;
  const showOutput = async (id: string) => { try { const text = await model.output(id); if (opened === id) { output.clear(); output.append(text); } } catch (error) { options.log(error instanceof Error ? error.message : "Process output failed."); } };
  const selected = (node: unknown): ProcessInfo | undefined => {
    const candidate = node ?? tree.selection[0];
    return typeof candidate === "object" && candidate !== null && "kind" in candidate && candidate.kind === "process" && "process" in candidate ? model.process((candidate.process as ProcessInfo).id) : undefined;
  };
  const subscriptions: vscode.Disposable[] = [changed, tree, output, model.onChange(() => { changed.fire(undefined); if (opened) void showOutput(opened); }),
    vscode.commands.registerCommand("mermaide.processes.refresh", () => model.refresh()),
    vscode.commands.registerCommand("mermaide.processes.stop", async (node) => { const process = selected(node); if (process) await model.stop(process.id); }),
    vscode.commands.registerCommand("mermaide.processes.openOutput", async (node) => { const process = selected(node); if (process) { opened = process.id; await showOutput(process.id); output.show(true); } }),
    vscode.commands.registerCommand("mermaide.processes.keep", async (node) => { const process = selected(node); if (process) await model.keep(process.id, !process.keep); }),
    vscode.commands.registerCommand("mermaide.processes.endSession", async (node) => { const process = selected(node); if (process) { const answer = await vscode.window.showWarningMessage(t("End this process's session and stop its processes? Kept processes continue running."), { modal: true }, t("End Session")); if (answer === t("End Session")) await model.endSession(process.sessionId); } }),
  ];
  return vscode.Disposable.from(...subscriptions);
}
