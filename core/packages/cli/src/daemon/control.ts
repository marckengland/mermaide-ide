import { assertServiceSettings } from "./compatibility.ts";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { setTimeout as pause } from "node:timers/promises";
import { readAttachRunFile } from "../discovery.ts";
import { readInstallation, serviceStopped, setServiceStopped, type ServicePlan } from "./service.ts";
const execute = promisify(execFile);
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
async function command(binary: string, args: string[]): Promise<{ code: number; stdout: string }> {
 try { const result = await execute(binary, args, { encoding: "utf8", timeout: 15000, maxBuffer: 65536, windowsHide: true }); return { code: 0, stdout: result.stdout }; }
 catch (error) { const failed = error as { code?: unknown; stdout?: string }; if (typeof failed.code !== "number") throw new Error("The user service manager could not run or exceeded its deadline."); return { code: failed.code, stdout: failed.stdout ?? "" }; }
}
async function required(binary: string, args: string[]) { if ((await command(binary, args)).code !== 0) throw new Error("The user service manager refused this operation. Inspect the service in your user session."); }
async function loaded(plan: ServicePlan): Promise<boolean> {
 if (plan.platform === "darwin") {
  const result = await command("/bin/launchctl", ["print", `gui/${process.getuid!()}/${plan.label}`]); if (result.code !== 0) return false;
  if (!result.stdout.split("\n").some(line => line.trim() === "path = " + plan.file)) throw new Error("A different loaded service owns this label."); return true;
 }
 const result = await command("systemctl", ["--user", "show", "--property=FragmentPath", "--value", plan.label + ".service"]);
 if (result.code !== 0 || !result.stdout.trim()) return false;
 if (result.stdout.trim() !== plan.file) throw new Error("A different loaded service owns this label.");
 return (await command("systemctl", ["--user", "is-active", "--quiet", plan.label + ".service"])).code === 0;
}
export async function startService(plan: ServicePlan, explicit = true): Promise<void> {
 if (!readInstallation(plan)) throw new Error("Daemon installation is missing.");
 if (explicit) setServiceStopped(plan, false); else if (serviceStopped(plan)) throw new Error("The daemon was explicitly stopped. Start it before attaching.");
 const run = readAttachRunFile(plan);
 if (run && alive(run.pid) && run.owner !== "daemon") throw new Error("A client-owned Core is running. Close its clients before starting the daemon; no ownership is transferred or killed.");
 const active = await loaded(plan);
 if (run && alive(run.pid) && active) return;
 if (plan.platform === "darwin") {
  if (!active) {
   const result = await command("/bin/launchctl", ["bootstrap", `gui/${process.getuid!()}`, plan.file]);
   if (!readInstallation(plan)) throw new Error("Daemon installation was removed during activation.");
   if (result.code !== 0 && !await loaded(plan)) throw new Error("The user service manager refused daemon activation.");
  }
  else {
   const result = await command("/bin/launchctl", ["kickstart", `gui/${process.getuid!()}/${plan.label}`]);
   if (result.code !== 0 && !await loaded(plan)) throw new Error("The user service manager refused daemon activation.");
  }
 } else { await required("systemctl", ["--user", "daemon-reload"]); await required("systemctl", ["--user", "enable", plan.label + ".service"]); await required("systemctl", ["--user", "start", plan.label + ".service"]); }
 if (serviceStopped(plan)) { await stopService(plan); throw new Error("The daemon was explicitly stopped during activation."); }
 const until = Date.now() + 30000;
 while (Date.now() < until) { if (serviceStopped(plan)) { await stopService(plan); throw new Error("The daemon was explicitly stopped during activation."); } const current = readAttachRunFile(plan); if (current && current.owner === "daemon" && alive(current.pid)) return; await pause(100); }
 throw new Error("The daemon did not become ready. It may be blocked by workspace ownership or startup configuration.");
}
export async function stopService(plan: ServicePlan): Promise<void> {
 if (!readInstallation(plan, { allowMissingUnit: true })) throw new Error("Daemon installation is missing.");
 setServiceStopped(plan, true);
 if (await loaded(plan)) {
  if (plan.platform === "darwin") await required("/bin/launchctl", ["bootout", `gui/${process.getuid!()}/${plan.label}`]);
  else await required("systemctl", ["--user", "stop", plan.label + ".service"]);
 }
 const until = Date.now() + 30000;
 while (Date.now() < until) { const run = readAttachRunFile(plan); if (!run || !alive(run.pid) || run.owner !== "daemon") return; await pause(100); }
 throw new Error("Daemon shutdown was not confirmed; installation and history were retained.");
}
export async function disableService(plan: ServicePlan): Promise<void> {
 await stopService(plan);
 if (plan.platform === "linux") await required("systemctl", ["--user", "disable", plan.label + ".service"]);
}
/** Only explicit installed services are started. Absence leaves the ordinary fallback unchanged. */
export async function ensureInstalledDaemon(input: { workspace: string; dataDir: string }, requested: NodeJS.ProcessEnv = process.env): Promise<boolean> {
 const plan = readInstallation(input); if (!plan) return false;
 assertServiceSettings(plan, requested);
 await startService(plan, false); return true;
}
