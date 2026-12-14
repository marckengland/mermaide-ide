import { connectionReview } from "./confirmation.ts";
import * as vscode from "vscode";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { MachineProfiles } from "./profiles.ts";
import { RemoteResolver } from "./resolver.ts";

// These APIs belong to the pinned Code-OSS resolver proposal, enabled only for
// this first-party UI extension. The workspace extension stays on the remote host.
interface ResolverApi {
  ResolvedAuthority: new (host: string, port: number, connectionToken: string) => unknown;
  workspace: typeof vscode.workspace & { registerRemoteAuthorityResolver(prefix: string, resolver: { resolve(authority: string): Promise<unknown> }): vscode.Disposable };
}
let resolver: RemoteResolver | undefined;
export function activate(context: vscode.ExtensionContext): void {
  const api = vscode as unknown as ResolverApi;
  const product = JSON.parse(readFileSync(join(vscode.env.appRoot, "product.json"), "utf8")) as { commit?: string; mermaideRemoteBuild?: string };
  resolver = new RemoteResolver({
    commit: product.commit ?? "", buildId: product.mermaideRemoteBuild ?? "",
    profiles: new MachineProfiles(join(context.globalStorageUri.fsPath, "connections")),
    review: async target => await vscode.window.showWarningMessage(
      vscode.l10n.t("Connect to remote Mermaide?"), { modal: true, detail: connectionReview(target, vscode.l10n.t) }, vscode.l10n.t("Connect")) === vscode.l10n.t("Connect"),
    open: async (authority, workspace) => { await vscode.commands.executeCommand("vscode.openFolder", vscode.Uri.from({ scheme: "vscode-remote", authority, path: workspace }), { forceNewWindow: true }); },
  });
  const active = resolver;
  context.subscriptions.push(api.workspace.registerRemoteAuthorityResolver("mermaide-ssh", { resolve: async authority => { const endpoint = await active.resolve(authority); return new api.ResolvedAuthority(endpoint.host, endpoint.port, endpoint.connectionToken); } }));
  context.subscriptions.push(vscode.commands.registerCommand("mermaide.remote.connect", async (input?: unknown) => {
    try {
      // Command arguments still require the visible review above; workspace files
      // and settings never supply profiles or authorize an SSH connection.
      if (input && typeof input === "object") { await active.connect(input as Parameters<RemoteResolver["connect"]>[0]); return; }
      const host = await vscode.window.showInputBox({ title: vscode.l10n.t("Remote Mermaide"), prompt: vscode.l10n.t("SSH host or configured alias"), ignoreFocusOut: true }); if (!host) return;
      const workspace = await vscode.window.showInputBox({ title: vscode.l10n.t("Remote Mermaide"), prompt: vscode.l10n.t("Absolute remote workspace path"), ignoreFocusOut: true }); if (!workspace) return;
      const server = await vscode.window.showInputBox({ title: vscode.l10n.t("Remote Mermaide"), prompt: vscode.l10n.t("Absolute path to the matching Mermaide remote-server bundle"), ignoreFocusOut: true }); if (!server) return;
      const sshConfig = await vscode.window.showInputBox({ title: vscode.l10n.t("Remote Mermaide"), prompt: vscode.l10n.t("Optional absolute local SSH configuration path (blank uses ~/.ssh/config)"), ignoreFocusOut: true }); if (sshConfig === undefined) return;
      const dataDir = await vscode.window.showInputBox({ title: vscode.l10n.t("Remote Mermaide"), prompt: vscode.l10n.t("Optional absolute remote Core data directory (blank uses the daemon default)"), ignoreFocusOut: true }); if (dataDir === undefined) return;
      await active.connect({ host, workspace, server, core: server.replace(/\/$/, "") + "/core", ...(sshConfig ? { sshConfig } : {}), ...(dataDir ? { dataDir } : {}) });
    } catch { await vscode.window.showErrorMessage(vscode.l10n.t("Remote Mermaide could not connect. Check the running daemon, matching server installation and verified SSH host key.")); }
  }));
  context.subscriptions.push({ dispose: () => { void active.dispose(); } });
}
export async function deactivate(): Promise<void> { await resolver?.dispose(); resolver = undefined; }
