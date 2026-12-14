import { createHash } from "node:crypto";
import { realpath } from "node:fs/promises";
import path from "node:path";
import * as vscode from "vscode";
import type { SpecMapNode, SpecMapSource, TaskReceipt } from "@mermaide/protocol";
import type { CoreCall } from "../chat/store.ts";
import type { PanelHost, PanelSpec } from "../webviews/panels.ts";
import { SpecMapNavigator, receiveSpecMapMessage } from "./map-navigation.ts";
import { specTarget } from "./tasks.ts";

/** The editor buffer must still match the source location, including unsaved edits. */
export async function openMapSource(workspace: string, source: SpecMapSource, beside = false): Promise<void> {
  const root = await realpath(workspace);
  const file = await realpath(path.resolve(root, source.file));
  const relative = path.relative(root, file);
  if (!relative || relative === ".." || relative.startsWith(".." + path.sep) || path.isAbsolute(relative)) throw new Error(vscode.l10n.t("The source is outside this workspace."));
  const document = await vscode.workspace.openTextDocument(vscode.Uri.file(file));
  if (createHash("sha256").update(document.getText()).digest("hex") !== source.sha256) throw new Error(vscode.l10n.t("The source changed. Save it and refresh the Spec Map."));
  if (source.line >= document.lineCount || source.endLine >= document.lineCount) throw new Error(vscode.l10n.t("The source location changed. Refresh the Spec Map."));
  const selection = new vscode.Range(source.line, 0, source.endLine, document.lineAt(source.endLine).text.length);
  await vscode.window.showTextDocument(document, { selection, preview: true, ...(beside ? { viewColumn: vscode.ViewColumn.Beside, preserveFocus: true } : {}) });
}

export function registerSpecMap(options: {
  workspace: string;
  call: CoreCall;
  panels: Pick<PanelHost, "show">;
  showReceipt: (receipt: TaskReceipt, identity?: SpecMapNode["details"]) => Promise<void>;
}): vscode.Disposable {
  const navigator = new SpecMapNavigator({ workspace: options.workspace, call: options.call, openSource: (source, beside) => openMapSource(options.workspace, source, beside), openReceipt: options.showReceipt });
  return vscode.commands.registerCommand("mermaide.specs.map", (argument?: unknown) => {
    const target = specTarget(argument);
    const spec: PanelSpec = {
      entry: "spec-map", viewType: "mermaide.specMap", title: vscode.l10n.t("Mermaide Spec Map"),
      grant: { routes: new Set(["listSpecs", "getSpecMap"]) },
      ...(target ? { initial: { spec: target.spec.id, query: { root: target.spec.root, ...(target.task ? { task: target.task } : {}) } } } : {}),
      onMessage: (webview, message) => receiveSpecMapMessage(navigator, webview, message),
    };
    options.panels.show(spec);
  });
}
