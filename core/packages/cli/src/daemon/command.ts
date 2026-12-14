import { homedir } from "node:os";
import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { defaultDataDir, readAttachRunFile } from "../discovery.ts";
import { connectCore } from "../connect.ts";
import { installService, readInstallation, removeInstallation, serviceEnvironment } from "./service.ts";
import { disableService, startService, stopService } from "./control.ts";
export async function runDaemonCommand(args: { action: string; workspace?: string; dataDir?: string; json: boolean }, launch: { node: string; entry: readonly string[] }): Promise<number> {
 try {
  const workspace = realpathSync(resolve(args.workspace ?? process.cwd())), dataDir = resolve(args.dataDir ?? process.env.MERMAIDE_CORE_DATA_DIR ?? defaultDataDir());
  const input = { platform: process.platform, home: homedir(), workspace, dataDir, ...launch };
  let plan = readInstallation(input, { allowMissingUnit: args.action === "uninstall" });
  if (args.action === "install") {
   const environment = serviceEnvironment(process.env, homedir());
   plan = installService({ ...input, environment });
  } else if (args.action === "start") { if (!plan) throw new Error("Install the workspace daemon first."); await startService(plan); }
  else if (args.action === "stop") { if (plan) await stopService(plan); }
  else if (args.action === "uninstall") { if (plan) { await disableService(plan); removeInstallation(plan); plan = undefined; } }
  let running = false, pid: number | null = null;
  const run = readAttachRunFile(input);
  if (run?.owner === "daemon") {
   try { const core = await connectCore({ workspace, dataDir, startIfMissing: false }); try { running = true; pid = core.run.pid; } finally { await core.close(); } } catch { /* Status never fabricates a healthy process from a stale PID. */ }
  }
  const result = { installed: plan !== undefined, running, pid, workspace, ...(plan ? { service: plan.label } : {}) };
  process.stdout.write(args.json ? JSON.stringify(result) + "\n" : `Daemon: ${running ? "running" : plan ? "installed, stopped" : "not installed"}${pid ? " (PID " + pid + ")" : ""}\n`);
  return args.action === "start" && !running ? 1 : 0;
 } catch (error) {
  const problem = error instanceof Error && /client-owned|Install the workspace|Windows service/.test(error.message) ? error.message : "Daemon operation failed. Inspect user-service availability, private installation files and workspace ownership.";
  if (args.json) process.stdout.write(JSON.stringify({ problem }) + "\n"); else process.stderr.write(problem + "\n"); return 1;
 }
}
