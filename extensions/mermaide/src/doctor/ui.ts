import { createHash } from "node:crypto";
import * as vscode from "vscode";
import { AuditPage, DoctorReport, SupportPreview, SupportDownload, type DoctorCheck } from "@mermaide/protocol";
import type { CoreCall } from "../chat/store.ts";

const t = vscode.l10n.t;
type Node = { kind: "check"; check: DoctorCheck } | { kind: "message"; label: string };
class DoctorTree implements vscode.TreeDataProvider<Node> {
  readonly #changed = new vscode.EventEmitter<Node | undefined>();
  readonly onDidChangeTreeData = this.#changed.event;
  #report: DoctorReport | undefined;
  #message = t("Run Doctor to check this workspace's setup.");
  set(report?: DoctorReport, message?: string) { this.#report = report; this.#message = message ?? ""; this.#changed.fire(undefined); }
  getChildren(): Node[] {
    return this.#report ? [...this.#report.checks.map(check => ({ kind: "check" as const, check })), { kind: "message", label: t("Snapshot from {0}. Refresh to check again.", this.#report.at) }] : [{ kind: "message", label: this.#message }];
  }
  getTreeItem(node: Node): vscode.TreeItem {
    if (node.kind === "message") { const item = new vscode.TreeItem(node.label, vscode.TreeItemCollapsibleState.None); item.command = { command: "mermaide.doctor.refresh", title: t("Run Doctor") }; return item; }
    const check = node.check, status = check.status === "pass" ? t("PASS") : check.status === "warn" ? t("WARN") : t("FAIL");
    const item = new vscode.TreeItem(t("{0} · {1}", status, check.label), vscode.TreeItemCollapsibleState.None);
    item.id = check.id; item.description = check.code; item.tooltip = t("Suggested fix: {0}", check.fix);
    item.iconPath = new vscode.ThemeIcon(check.status === "pass" ? "pass" : check.status === "warn" ? "warning" : "error");
    item.accessibilityInformation = { label: t("{0}, {1}, {2}. Suggested fix: {3}", check.label, status, check.code, check.fix) };
    return item;
  }
  dispose() { this.#changed.dispose(); }
}

/** Native host-only diagnostics and review-before-save. No webview gets support bytes or save authority. */
export function registerDoctor(call: CoreCall): vscode.Disposable {
  const tree = new DoctorTree(), view = vscode.window.createTreeView("mermaide.doctor", { treeDataProvider: tree, showCollapseAll: false });
  const documents = new Map<string, string>(); let disposed = false, exporting = false, generation = 0;
  const refresh = async () => {
    const mine = ++generation;
    try { const reply = await call("getDoctor", {}); if (disposed || mine !== generation) return; if (!reply.ok) throw new Error("unavailable"); tree.set(DoctorReport.parse(reply.value)); }
    catch { if (!disposed && mine === generation) tree.set(undefined, t("Doctor is unavailable. Reconnect Core and refresh.")); }
  };
  const exportSupport = async () => {
    if (disposed || exporting) return; exporting = true; documents.clear();
    try {
      const response = await call("prepareSupport", { body: {} }); if (disposed) return; if (!response.ok) throw new Error("unavailable");
      const preview = SupportPreview.parse(response.value);
      if (new Set(preview.files.map(file => file.name)).size !== preview.files.length || preview.files.reduce((sum, file) => sum + Buffer.byteLength(file.contents), 0) > 1024 * 1024 || createHash("sha256").update(JSON.stringify(preview.files)).digest("hex") !== preview.digest) throw new Error("Invalid support preview.");
      const reviewed = new Set<string>();
      for (;;) {
        if (disposed) return;
        if (Date.parse(preview.expiresAt) <= Date.now()) throw new Error("Expired preview.");
        const items = [...preview.files.map(file => ({ id: file.name, label: file.name, description: reviewed.has(file.name) ? t("Reviewed") : t("Open read-only preview") })), ...(reviewed.size === preview.files.length ? [{ id: "save", label: t("Save reviewed ZIP…"), description: t("Saves exactly these files. Nothing is uploaded.") }] : []), { id: "cancel", label: t("Cancel"), description: "" }];
        const selected = await vscode.window.showQuickPick(items, { title: t("Review support bundle"), placeHolder: t("Open each file before saving. Raw logs, config values and file contents are excluded."), ignoreFocusOut: true });
        if (disposed || !selected || selected.id === "cancel") return;
        const file = preview.files.find(file => file.name === selected.id);
        if (file) {
          const uri = vscode.Uri.parse(`mermaide-doctor-support:/${preview.id}/${file.name}`); documents.set(uri.toString(), file.contents);
          const document = await vscode.workspace.openTextDocument(uri); if (disposed) return;
          await vscode.window.showTextDocument(document, { preview: true, preserveFocus: false });
          const continued = await vscode.window.showInformationMessage(t("Review {0}, then continue when you are ready.", file.name), t("Continue review"), t("Cancel"));
          if (disposed || continued !== t("Continue review")) return;
          reviewed.add(file.name); continue;
        }
        if (selected.id !== "save" || reviewed.size !== preview.files.length) return;
        const destination = await vscode.window.showSaveDialog({ title: t("Save reviewed support bundle"), saveLabel: t("Save reviewed ZIP"), filters: { ZIP: ["zip"] } });
        if (disposed || !destination) return;
        if (destination.scheme !== "file") throw new Error("Choose a local destination.");
        const result = await call("downloadSupport", { params: { id: preview.id }, body: { digest: preview.digest } }); if (disposed) return; if (!result.ok) throw new Error("unavailable");
        const download = SupportDownload.parse(result.value), bytes = Buffer.from(download.base64, "base64");
        if (bytes.toString("base64") !== download.base64 || createHash("sha256").update(bytes).digest("hex") !== download.sha256) throw new Error("Support bytes changed.");
        await vscode.workspace.fs.writeFile(destination, bytes);
        await vscode.window.showInformationMessage(t("Reviewed support bundle saved. Nothing was uploaded.")); return;
      }
    } catch { if (!disposed) await vscode.window.showWarningMessage(t("Support bundle could not be saved. Review a new preview and choose a local ZIP destination.")); }
    finally { exporting = false; }
  };
  const inspectAudit = async () => {
    try { const response=await call("getAudit",{query:{limit:50,verify:"true"}}); if(disposed)return;if(!response.ok)throw Error("unavailable");
      const page=AuditPage.parse(response.value),uri=vscode.Uri.parse("mermaide-doctor-support:/audit/actions.json");
      documents.set(uri.toString(),JSON.stringify(page,null,2)+"\n");const document=await vscode.workspace.openTextDocument(uri);if(!disposed)await vscode.window.showTextDocument(document,{preview:true,preserveFocus:false});
    }catch{if(!disposed)await vscode.window.showWarningMessage(t("Action audit inspection is unavailable. Run Doctor and retain the existing evidence."));}
  };
  const subscriptions = [view, tree, vscode.workspace.registerTextDocumentContentProvider("mermaide-doctor-support", { provideTextDocumentContent: uri => documents.get(uri.toString()) ?? t("This support preview is no longer available.") }),
    vscode.commands.registerCommand("mermaide.doctor.open", async () => { await vscode.commands.executeCommand("mermaide.doctor.focus"); await refresh(); }),
    vscode.commands.registerCommand("mermaide.doctor.refresh", refresh), vscode.commands.registerCommand("mermaide.audit.open",inspectAudit), vscode.commands.registerCommand("mermaide.doctor.exportSupport", exportSupport)];
  return { dispose() { disposed = true; generation++; documents.clear(); for (const item of subscriptions) item.dispose(); } };
}
