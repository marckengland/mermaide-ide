import * as vscode from "vscode";
import { ExternalCommand, ExternalInventory, Session, type SessionId } from "@mermaide/protocol";
import type { CoreCall } from "./chat/store.ts";

/** Task dispatch remains in TaskRunner; selection alone has no execution side effects. */
export async function selectExternalTaskAgent(call: CoreCall): Promise<string | undefined> {
  const result = await call("listExternalAgents", {}); if (!result.ok) throw new Error(result.error.message);
  const inventory = ExternalInventory.parse(result.value), agents = inventory.agents.filter(agent => agent.installed && !agent.problem);
  if (!agents.length) { await vscode.window.showInformationMessage(vscode.l10n.t("Install or add an agent with External ACP Agents before dispatching a task.")); return; }
  const selected = await vscode.window.showQuickPick(agents.map(agent => ({ label: agent.name, description: agent.id, detail: vscode.l10n.t("Core verification and supervised review still run."), agent })), { title: vscode.l10n.t("Run Task with External Agent"), matchOnDescription: true });
  return selected ? `external/${selected.agent.id}` : undefined;
}

/** Native controls keep installation and process selection out of untrusted webview messages. */
export function registerExternalAgents(call: CoreCall, open: (id: SessionId) => Promise<void>): vscode.Disposable {
  const t = vscode.l10n.t;
  const request = async (route: Parameters<CoreCall>[0], input: Parameters<CoreCall>[1] = {}) => { const result = await call(route, input); if (!result.ok) throw new Error(result.error.message); return result.value; };
  return vscode.commands.registerCommand("mermaide.externalAgents.open", async () => {
    try {
      const inventory = ExternalInventory.parse(await request("listExternalAgents"));
      type Item = vscode.QuickPickItem & { agent?: ExternalInventory["agents"][number]; action?: "add" | "public" | "hosts" | "local" };
      const items: Item[] = inventory.agents.map(agent => ({ label: agent.name, description: agent.installed ? t("Start ACP session · {0}", agent.source) : t("Install · {0}", agent.source), detail: (agent.problem ?? ("version" in agent ? `${agent.id} · ${agent.version}` : agent.command)) + ("distribution" in agent && agent.installed ? ` · ${agent.checksumVerified ? t("Archive checksum verified") : t("No archive checksum verified")}` : ""), agent }));
      items.push({ label: t("Configure Agent Hosts…"), action: "hosts", detail: t("Review exact API hosts for a provider or region. Empty means no network access.") }, { label: t("Add ACP Agent by Command…"), action: "add" }, { label: inventory.public ? t("Disable Public ACP Registry") : t("Enable Public ACP Registry…"), action: "public", detail: inventory.warning ?? t("The public registry is optional. Listing agents never installs or starts them.") });
      items.push({ label: t("Allow Local Agent Servers…"), action: "local", detail: t("Off by default. Review access to this machine's services and listeners reachable from the LAN.") });
      const selected = await vscode.window.showQuickPick(items, { title: t("External ACP Agents"), matchOnDescription: true, matchOnDetail: true });
      if (!selected) return;
      if (selected.action === "public") { if (!inventory.public && await vscode.window.showWarningMessage(t("Fetch the public ACP registry through Core? Its listings are third-party metadata and require a separate install."), { modal: true }, t("Enable")) !== t("Enable")) return; await request("putExternalAgentSettings", { body: { public: !inventory.public } }); return; }
      if (selected.action === "hosts") {
        const agent = await vscode.window.showQuickPick(inventory.agents.map(agent => ({ label: agent.name, description: agent.id, agent })), { title: t("Agent Network Access") }); if (!agent) return;
        const value = await vscode.window.showInputBox({ title: t("Allowed Agent Hosts"), value: agent.agent.hosts.join(", "), prompt: t("Comma-separated exact API hosts. Empty means no network access. Applying this stops active external turns.") }); if (value === undefined) return;
        const hosts = ExternalCommand.shape.hosts.parse(value.split(",").map(host => host.trim()).filter(Boolean));
        if (await vscode.window.showWarningMessage(t("Apply these network hosts for {0} and stop active external turns?", agent.agent.name), { modal: true, detail: hosts.join("\n") || t("No network access") }, t("Apply")) !== t("Apply")) return;
        await request("putExternalAgentSettings", { body: { public: inventory.public, agent: { id: agent.agent.id, hosts } } }); return;
      }
      if (selected.action === "local") {
        const picked = await vscode.window.showQuickPick(inventory.agents.filter(agent => agent.installed && !agent.problem || agent.localServers).map(agent => ({ label: agent.name, description: agent.localServers ? t("Local servers enabled") : t("Local servers disabled"), agent })), { title: t("Local Agent Servers") });
        if (!picked) return;
        const enabled = !picked.agent.localServers, action = enabled ? t("Allow Local Servers") : t("Disable Local Servers");
        const detail = enabled ? t("This agent can access other services on this machine and expose listeners to the LAN. Internet API hosts and credential restrictions stay separate. Applying this stops active external turns. Supported on macOS only.") : t("Disable local servers and stop active external turns.");
        if (await vscode.window.showWarningMessage(t("Change local-server access for {0}?", picked.agent.name), { modal: true, detail }, action) !== action) return;
        await request("putExternalAgentSettings", { body: { public: inventory.public, agent: { id: picked.agent.id, hosts: picked.agent.hosts, localServers: enabled } } }); return;
      }
      if (selected.action === "add") {
        const id = await vscode.window.showInputBox({ title: t("ACP Agent ID"), prompt: t("Lowercase letters, digits and hyphens; start with a letter.") }); if (id === undefined) return;
        const command = await vscode.window.showInputBox({ title: t("ACP Executable"), prompt: t("Executable path or command name. Arguments are entered separately. Do not enter credentials.") }); if (command === undefined) return;
        const argv = await vscode.window.showInputBox({ title: t("ACP Arguments"), value: "[]", prompt: t("JSON array of arguments, for example [\"acp\"]. Do not enter credentials.") }); if (argv === undefined) return;
        const hosts = await vscode.window.showInputBox({ title: t("Allowed Agent Hosts"), value: "", prompt: t("Comma-separated exact API hosts. Empty means no network access. Credentials stay with the agent.") }); if (hosts === undefined) return;
        const value = ExternalCommand.parse({ id, name: id, command, args: JSON.parse(argv), hosts: hosts.split(",").map(host => host.trim()).filter(Boolean) });
        await request("addExternalAgent", { body: value }); return;
      }
      const agent = selected.agent; if (!agent) return;
      if (agent.problem) throw new Error(agent.problem);
      if (!agent.installed) {
        const source = "distribution" in agent ? JSON.stringify(agent.distribution) : "";
        const approve = t("Install");
        if (await vscode.window.showWarningMessage(t("Install {0} ({1}) into Mermaide's private data directory?", agent.name, "version" in agent ? agent.version : agent.id), { modal: true, detail: `${source}\n${t("Checksums are verified when supplied. Package installation disables npm lifecycle scripts. The agent is separate software with its own license and account.")}` }, approve) !== approve) return;
        await request("installExternalAgent", { params: { id: agent.id }, body: { fingerprint: agent.fingerprint } }); return;
      }
      const session = Session.parse(await request("createSession", { body: { title: `External: ${agent.name}`, model: `external/${agent.id}`, agent: "build", mode: "supervised" } }));
      await open(session.id);
    } catch (error) { await vscode.window.showErrorMessage(t("External agent: {0}", error instanceof Error ? error.message : String(error))); }
  });
}
