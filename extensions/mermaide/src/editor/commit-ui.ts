import * as vscode from "vscode";
import type { CoreCall } from "../chat/store.ts";
import { CommitMessageInput } from "./commit.ts";

interface Repository { readonly rootUri: vscode.Uri; readonly inputBox: { value: string } }
const repositoryLike = (value: unknown): value is Repository => typeof value === "object" && value !== null && "rootUri" in value && value.rootUri instanceof vscode.Uri && "inputBox" in value && typeof value.inputBox === "object" && value.inputBox !== null && "value" in value.inputBox && typeof value.inputBox.value === "string";

export function registerCommitMessages(call: CoreCall): vscode.Disposable {
  const controller = new CommitMessageInput(call);
  return vscode.commands.registerCommand("mermaide.editor.generateCommitMessage", async (sourceControl: unknown) => {
    try {
      const extension = vscode.extensions.getExtension("vscode.git");
      const exported: unknown = extension && (extension.isActive ? extension.exports : await extension.activate());
      const api: unknown = typeof exported === "object" && exported !== null && "getAPI" in exported && typeof exported.getAPI === "function" ? exported.getAPI(1) : undefined;
      const repositories = typeof api === "object" && api !== null && "repositories" in api && Array.isArray(api.repositories) ? api.repositories.filter(repositoryLike) : [];
      const uri = typeof sourceControl === "object" && sourceControl !== null && "rootUri" in sourceControl && sourceControl.rootUri instanceof vscode.Uri ? sourceControl.rootUri : undefined;
      let repository = uri ? repositories.find((entry) => entry.rootUri.toString() === uri.toString()) : repositories.length === 1 ? repositories[0] : undefined;
      if (!repository && repositories.length > 1) repository = (await vscode.window.showQuickPick(repositories.map((entry) => ({ label: vscode.workspace.asRelativePath(entry.rootUri), description: entry.rootUri.fsPath, repository: entry })), { placeHolder: vscode.l10n.t("Generate a commit message for which repository?") }))?.repository;
      if (!repository) { if (!repositories.length) void vscode.window.showInformationMessage(vscode.l10n.t("No Git repository is open, or the Git extension is off.")); return; }
      const selected = repository;
      const result = await vscode.window.withProgress({ location: vscode.ProgressLocation.SourceControl, title: vscode.l10n.t("Generating commit message…") }, () => controller.generate({ repository: selected.rootUri.fsPath, input: selected.inputBox }));
      if (!result.ok) void vscode.window.showWarningMessage(vscode.l10n.t("The commit message wasn't generated: {0}", result.error.message));
      return result;
    } catch (error) { void vscode.window.showErrorMessage(vscode.l10n.t("The commit message wasn't generated: {0}", error instanceof Error ? error.message : String(error))); }
  });
}
