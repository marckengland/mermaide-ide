import { execFile } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import * as vscode from "vscode";
import { StorageCategory } from "@mermaide/protocol";
import type { CoreBridge } from "../bridge/bridge.ts";
import type { CoreLaunch } from "../bridge/supervisor.ts";
import { StorageMaintenance, type CleanupPreview, type ImportPreview } from "./maintenance.ts";

export function registerStorage(context: vscode.ExtensionContext, launch: Pick<CoreLaunch, "node" | "entry" | "workspace">, bridge: () => CoreBridge | undefined): void {
  const previews = new Map<string, string>(); let sequence = 0;
  context.subscriptions.push(vscode.workspace.registerTextDocumentContentProvider("mermaide-storage-review", { provideTextDocumentContent: uri => previews.get(uri.toString()) ?? "Review expired." }));
  const showReview = async (value: unknown) => {
    const uri = vscode.Uri.parse(`mermaide-storage-review:/review-${++sequence}.json`); previews.set(uri.toString(), JSON.stringify(value, null, 2));
    // Retain only the current bounded preview; archived data itself never enters the webview.
    for (const key of [...previews.keys()].slice(0, -1)) previews.delete(key);
    await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(uri), { preview: true });
  };
  const dataDir = process.env.MERMAIDE_CORE_DATA_DIR || join(homedir(), ".mermaide", "data"), configDir = process.env.MERMAIDE_CONFIG_DIR || join(homedir(), ".mermaide");
  const run = async (args: readonly string[]): Promise<unknown> => {
    const env: NodeJS.ProcessEnv = { PATH: process.env.PATH ?? "", HOME: homedir(), USERPROFILE: homedir(), MERMAIDE_TEST: process.env.MERMAIDE_TEST, MERMAIDE_KEYCHAIN: process.env.MERMAIDE_KEYCHAIN };
    const { stdout } = await promisify(execFile)(launch.node, [...launch.entry, "data", ...args, "--data-dir", dataDir, "--config-dir", configDir, "--json"], { env, timeout: 10 * 60_000, maxBuffer: 64 * 1024 * 1024, windowsHide: true });
    return JSON.parse(stdout);
  };
  const maintenance = new StorageMaintenance({
    offline: async operation => { const core = bridge(); if (!core) throw new Error("The Agent Core is unavailable."); return core.maintenance(operation); }, run,
    pickMode: async () => {
      const choice = await vscode.window.showQuickPick([{ label: vscode.l10n.t("Apply retention limits"), value: "retention" as const }, { label: vscode.l10n.t("Clean all unprotected records in this category"), value: "all" as const }], { title: vscode.l10n.t("Choose cleanup scope") }); return choice?.value ?? null;
    },
    reviewCleanup: async (plan: CleanupPreview) => {
      await showReview(plan);
      const keep = vscode.l10n.t("Clean and keep recovery copy"), discard = vscode.l10n.t("Permanently remove"), decision = await vscode.window.showWarningMessage(vscode.l10n.t("Remove {0} reviewed items? {1} protected records remain. Review the open plan before continuing. A recovery copy uses space; permanent removal cannot be undone.", plan.candidates.length, plan.protectedRecords), { modal: false, detail: plan.notice }, keep, discard);
      return decision === keep ? "keep" : decision === discard ? "discard" : null;
    },
    saveArchive: async () => (await vscode.window.showSaveDialog({ defaultUri: vscode.Uri.joinPath(vscode.Uri.file(homedir()), `mermaide-${new Date().toISOString().slice(0,10)}.mermaide-backup`), filters: { "Mermaide backup": ["mermaide-backup"] }, saveLabel: vscode.l10n.t("Export backup") }))?.fsPath ?? null,
    openArchive: async () => (await vscode.window.showOpenDialog({ canSelectFiles: true, canSelectFolders: false, canSelectMany: false, filters: { "Mermaide backup": ["mermaide-backup"] }, openLabel: vscode.l10n.t("Inspect backup") }))?.[0]?.fsPath ?? null,
    reviewImport: async (preview: ImportPreview) => {
      await showReview(preview);
      const namespaces = [...new Set(preview.manifest.files.flatMap(file => { const match = /^workspaces\/([a-f0-9]{32})\//.exec(file.path); return match ? [match[1]!] : []; }))];
      const keep = vscode.l10n.t("Keep stored workspace namespaces"), map = vscode.l10n.t("Move one namespace to this workspace");
      const mode = namespaces.length ? await vscode.window.showQuickPick([keep, map], { title: vscode.l10n.t("Imported workspace history") }) : keep; if (!mode) return null;
      let mapping: string | undefined;
      if (mode === map) { const old = await vscode.window.showQuickPick(namespaces, { title: vscode.l10n.t("Choose the stored namespace to move") }); if (!old) return null; mapping = `${old}=${launch.workspace}`; }
      const approve = vscode.l10n.t("Import reviewed backup");
      const choice = await vscode.window.showWarningMessage(vscode.l10n.t("Import {0} files and replace matching local files? Imported configuration needs a fresh review. Runtime tokens, keychain secrets and prior trust are excluded. A local recovery copy is kept.", preview.manifest.files.length), { modal: false }, approve);
      return choice === approve ? { ...(mapping ? { mapping } : {}) } : null;
    },
    reviewInstalledImport: async () => {
      const keep = vscode.l10n.t("Keep imported data"), undo = vscode.l10n.t("Undo import");
      const choice = await vscode.window.showInformationMessage(vscode.l10n.t("The backup was verified and imported. Keep the imported data and restart Core, or undo the import now. Later changes can make this recovery receipt stale."), { modal: true }, keep, undo);
      return choice === keep ? "keep" : "undo";
    },
    notify: (message, recoveryId) => {
      const undo = vscode.l10n.t("Undo data operation");
      void vscode.window.showInformationMessage(message, ...(recoveryId ? [undo] : [])).then(choice => { if (recoveryId && choice === undo) void maintenance.undo(recoveryId).catch(report); });
    },
  });
  const report = (error: unknown) => { void vscode.window.showErrorMessage(vscode.l10n.t("Storage operation failed: {0}", error instanceof Error ? error.message : "Operation unavailable")); };
  const bind = (command: string, operation: () => Promise<void>) => context.subscriptions.push(vscode.commands.registerCommand(command, () => operation().catch(report)));
  bind("mermaide.storage.export", () => maintenance.export()); bind("mermaide.storage.import", () => maintenance.import());
  for (const category of StorageCategory.options) bind(`mermaide.storage.clean.${category}`, () => maintenance.clean(category));
}
