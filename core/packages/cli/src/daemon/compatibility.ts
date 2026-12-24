import { join } from "node:path";
import { workspaceHash } from "../discovery.ts";
import { readDaemonNetwork } from "./network.ts";
import { serviceStartupDefaults, type ServicePlan } from "./service.ts";
const enabled = (value: string | undefined) => value === "1" || value === "true";
/** Messages contain only fixed text and names of supported settings. */
export class DaemonSettingsError extends Error {}
/** Check startup restrictions before activation; a later healthy-state sync is too late. */
export function assertServiceSettings(plan: ServicePlan, requested: NodeJS.ProcessEnv): void {
 for (const name of ["HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "MERMAIDE_CA_FILES", "NODE_EXTRA_CA_CERTS"]) {
  const desired = requested[name] ?? requested[name.toLowerCase()]; if (!desired) continue;
  const configured = plan.environment[name] ?? "";
  const normalize = (value: string) => name.endsWith("_PROXY") && name !== "NO_PROXY" && value ? new URL(value).href : value;
  if (normalize(configured) !== normalize(desired)) throw new DaemonSettingsError("Daemon network/proxy/CA settings differ (" + name + "). Reinstall with matching startup settings before attaching.");
 }
 for (const name of [...Object.keys(serviceStartupDefaults), "MERMAIDE_SHELL", "MERMAIDE_REPLY_LANGUAGE", "MERMAIDE_DEFAULT_MODEL"]) {
  const desired = requested[name]; if (desired === undefined || desired === "") continue;
  const actual = plan.environment[name] ?? (name === "MERMAIDE_SHELL" ? plan.environment.SHELL ?? "/bin/sh" : serviceStartupDefaults[name] ?? "");
  if (desired !== actual) throw new DaemonSettingsError("Daemon startup limits or runtime settings differ (" + name + "). Reinstall with matching settings before attaching.");
 }
 const display = requested.MERMAIDE_DISPLAY_LANGUAGE, configured = plan.environment.MERMAIDE_REPLY_LANGUAGE || plan.environment.MERMAIDE_DISPLAY_LANGUAGE;
 if (display && configured && !requested.MERMAIDE_REPLY_LANGUAGE && display.toLowerCase().split(/[-_]/)[0] !== configured.toLowerCase().split(/[-_]/)[0]) throw new DaemonSettingsError("Daemon startup language differs. Reinstall with matching display/reply language.");
 if (enabled(requested.MERMAIDE_LOCAL_ONLY)) {
  const saved = readDaemonNetwork(join(plan.dataDir, "daemon", workspaceHash(plan.workspace) + ".network.json"));
  const actual = saved ?? { localOnly: enabled(plan.environment.MERMAIDE_LOCAL_ONLY), allowHosts: (plan.environment.MERMAIDE_LOCAL_ONLY_ALLOW ?? "").split(",").map(value => value.trim()).filter(Boolean) };
  const allowed = new Set((requested.MERMAIDE_LOCAL_ONLY_ALLOW ?? "").split(",").map(value => value.trim()).filter(Boolean));
  if (!actual.localOnly || actual.allowHosts.some(host => !allowed.has(host))) throw new DaemonSettingsError("Daemon local-only startup settings are broader than this client permits.");
 }
}
