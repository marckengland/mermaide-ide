import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { connectCore } from "../connect.ts";
import { terminalText } from "../terminal-text.ts";
import { snapshotRunConfig } from "./config.ts";
import { executeRun, type RunResult } from "./client.ts";
import type { RunArgs } from "./args.ts";
import { ensureWindowsPrivateDirectory, writeWindowsPrivateFile } from "../../../storage/src/windows-privacy.ts";

export async function runCommand(args: RunArgs, defaults: { workspace: string; dataDir: string; entry: string }): Promise<number> {
  const controller = new AbortController(), stop = () => controller.abort();
  process.once("SIGINT", stop); process.once("SIGTERM", stop);
  const timer = setTimeout(stop, args.timeout * 1000);
  let directory: string | undefined, core: Awaited<ReturnType<typeof connectCore>> | undefined;
  let result: RunResult = { version: 1, outcome: "error", exitCode: 3, cost: { usd: null, complete: false }, problem: "Run could not start. Check the policy, workspace and exclusive Core ownership." };
  try {
    const workspace = await realpath(resolve(args.workspace ?? defaults.workspace)), config = snapshotRunConfig(resolve(args.policy), args.budget);
    directory = await mkdtemp(join(tmpdir(), "mermaide-ci-"));
    const file = join(directory, "run.json");
    if (process.platform === "win32") { ensureWindowsPrivateDirectory(directory); writeWindowsPrivateFile(file, JSON.stringify(config)); }
    else await writeFile(file, JSON.stringify(config), { mode: 0o600, flag: "wx" });
    core = await connectCore({ workspace, dataDir: resolve(args.dataDir ?? defaults.dataDir), startIfMissing: true, exclusive: true, signal: controller.signal, launch: { executable: process.execPath, args: [defaults.entry], serveArgs: ["--run-config", file] } });
    result = await executeRun(core.client, args, config.id, controller.signal);
  } catch { /* Generic diagnostics never echo untrusted policy contents, paths or credentials. */ }
  finally {
    clearTimeout(timer); process.off("SIGINT", stop); process.off("SIGTERM", stop);
    try { await core?.close(); } catch { result = { ...result, outcome: "error", exitCode: 3, cost: { ...result.cost, complete: false }, problem: "The owned Core did not confirm shutdown." }; }
    if (directory) await rm(directory, { recursive: true, force: true });
  }
  if (args.json) process.stdout.write(JSON.stringify(result) + "\n");
  else {
    if (result.output) process.stdout.write(terminalText(result.output) + "\n");
    process.stderr.write(`${result.outcome}; cost ${result.cost.usd === null ? "unknown" : (result.cost.complete ? "$" : "at least $") + result.cost.usd}${result.cost.complete ? "" : " (incomplete)"}.\n${result.problem ?? ""}\n`);
  }
  return result.exitCode;
}
