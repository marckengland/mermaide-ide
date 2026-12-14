import type { RemoteTarget } from "../../../../core/packages/cli/src/remote/target.ts";
type Translate = (message: string, ...args: string[]) => string;
const english: Translate = (message, ...args) => message.replace(/\{(\d+)\}/g, (_match, index: string) => args[Number(index)] ?? "");
/** Every connection-affecting override is visible before its profile is saved. */
export function connectionReview(target: Omit<RemoteTarget, "commit" | "buildId">, t: Translate = english): string {
  return t("SSH host: {0}\nWorkspace: {1}\nCore: {2}\nServer: {3}\nSSH configuration: {4}\nRemote Core data: {5}", target.host, target.workspace, target.core, target.server ?? "", target.sshConfig ?? t("Default user SSH configuration"), target.dataDir ?? t("Daemon default"))
    + "\n\n" + t("This runs the installed Mermaide server on that host. Your SSH known-host entry must already be verified. Files, terminals and agent tools run remotely.")
    + "\n\n" + t("An SSH configuration can change the destination and known-host checks or execute a local ProxyCommand. Review a custom file before connecting.");
}
