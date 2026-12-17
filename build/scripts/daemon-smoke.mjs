import { spawn, execFile } from "node:child_process";
import { promisify } from "node:util";
import { join } from "node:path";
import { homedir } from "node:os";
import { readlinkSync } from "node:fs";
import { connectCore } from "../../core/packages/cli/src/connect.ts";
import { stopVerificationApp } from "./verify-process.mjs";
const execute = promisify(execFile);

/** Real isolated user service, actual packaged IDE, no provider credentials or prompts. */
export async function verifyDaemon({ platform, appRoot, executable, common, keychainSwitches, workspace, dataDir, environment, proxy, userDataDir, connectWorkbench, waitFor, check, modelCalls, sample, statusExpression }) {
 if (platform !== "darwin" && platform !== "linux") { check(true, "packaged daemon service remains unverified on this platform (backlog)"); return; }
 const node = join(appRoot, "core", "node"), entry = join(appRoot, "core", "mermaide.mjs"), before = modelCalls();
 const serviceEnv = platform === "linux" ? { ...environment, HOME: homedir(), XDG_CONFIG_HOME: join(homedir(), ".config") } : environment;
 const command = async action => JSON.parse((await execute(node, [entry, "daemon", action, "--workspace", workspace, "--data-dir", dataDir, "--json"], { env: serviceEnv, timeout: 45000, maxBuffer: 65536 })).stdout);
 let app, connection, attached, sampler;
 try {
  const installed = await command("install");
  check(installed.installed === true, "packaged daemon installs only its isolated workspace user service");
  if (platform === "linux") {
   const unit = join(homedir(), ".config", "systemd", "user", installed.service + ".service");
   await execute("systemd-analyze", ["--user", "verify", unit], { env: serviceEnv, timeout: 15000, maxBuffer: 65536 });
  }
  const starts = await Promise.allSettled(platform === "linux" ? [command("start"), command("start")] : [command("start")]);
  const [started, concurrent] = starts.map(result => {
   if (result.status === "rejected") throw result.reason;
   return result.value;
  });
  check(started.running && Number.isInteger(started.pid), "packaged user service starts the bundled Core"); if (!started.running) throw new Error("Packaged daemon did not start.");
  if (platform === "linux") {
   const { stdout } = await execute("systemctl", ["--user", "show", "--property=MainPID", "--value", started.service + ".service"], { env: serviceEnv, timeout: 15000 });
   check(concurrent.running && concurrent.pid === started.pid && Number(stdout.trim()) === started.pid, "concurrent activation converges on one systemd-owned Core PID");
   check(readlinkSync("/proc/" + started.pid + "/cwd") === workspace, "systemd starts the packaged daemon in the exact workspace directory");
  }
  attached = await connectCore({ workspace, dataDir, startIfMissing: false });
  check(attached.run.owner === "daemon" && !attached.owned, "packaged daemon publishes authenticated run-file ownership");
  const created = await attached.client.call("createSession", { body: { title: "Packaged daemon retained session" } }); if (!created.ok) throw new Error("Daemon session unavailable.");
  const session = created.value.id, pid = attached.run.pid; await attached.close(); attached = undefined;
  app = spawn(executable, [...common, ...keychainSwitches, `--proxy-server=${proxy}`, "--remote-debugging-port=0", "--disable-workspace-trust", "--skip-welcome", "--skip-release-notes", workspace], { env: environment, stdio: ["ignore", "pipe", "pipe"], detached: true }); app.stdout.resume(); app.stderr.resume();
  sampler = setInterval(() => { void sample(pid); }, 1000);
  connection = await waitFor(async () => { const candidate = await connectWorkbench(userDataDir); if (!candidate) return undefined; if (!await candidate.evaluate('document.title.includes("Mermaide")')) { candidate.close(); return undefined; } return candidate; }, 60000);
  if (!connection) throw new Error("Packaged daemon IDE did not open.");
  const healthy = await waitFor(() => connection.evaluate(statusExpression).then(value => value === "Mermaide Core: healthy"), 45000);
  check(Boolean(healthy), "packaged IDE attaches to the user-service Core");
  const status = await command("status"); check(status.pid === pid, "packaged IDE uses the same daemon PID without a competing Core");
  connection.close(); connection = undefined; await stopVerificationApp(app); app = undefined;
  check((await command("status")).pid === pid, "closing the packaged IDE leaves its daemon Core running");
  attached = await connectCore({ workspace, dataDir, startIfMissing: false }); check((await attached.client.call("getSession", { params: { id: session } })).ok, "packaged daemon retains the session after every window closes"); await attached.close(); attached = undefined;
  await command("stop"); check(!(await command("status")).running, "explicit packaged daemon Stop is confirmed");
  await command("uninstall"); check(!(await command("status")).installed, "packaged daemon rollback removes only its service registration");
  check(modelCalls() === before, "packaged daemon lifecycle, IDE attachment and rollback make zero model calls");
 } finally {
  clearInterval(sampler); connection?.close(); await stopVerificationApp(app); await attached?.close();
  // Cleanup failure is fatal; keep the isolated profile and data for recovery rather than hiding it.
  await command("uninstall");
 }
}
