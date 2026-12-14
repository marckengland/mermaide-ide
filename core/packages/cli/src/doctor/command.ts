import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { DoctorReport } from "@mermaide/protocol";
import { connectCore } from "../connect.ts";

export const doctorExitCode = (report: DoctorReport): number => !report.complete || report.checks.some(check => check.status === "fail") ? 1 : 0;
export const formatDoctor = (report: DoctorReport): string => ["Mermaide Doctor · " + report.at, ...report.checks.map(check => `${check.status.toUpperCase()} ${check.label} (${check.code})\n  Fix: ${check.fix}`), report.complete ? "Checks completed." : "Some checks could not complete."].join("\n") + "\n";

export async function runDoctor(args: { workspace?: string; dataDir?: string; json: boolean }, defaults: { workspace: string; dataDir: string; entry: string }): Promise<number> {
  const controller = new AbortController(), cancel = () => controller.abort();
  process.once("SIGINT", cancel); process.once("SIGTERM", cancel);
  let core: Awaited<ReturnType<typeof connectCore>> | undefined;
  try {
    core = await connectCore({ workspace: realpathSync(resolve(args.workspace ?? defaults.workspace)), dataDir: resolve(args.dataDir ?? defaults.dataDir), startIfMissing: true, signal: controller.signal, launch: { executable: process.execPath, args: [defaults.entry], serveArgs: ["--diagnostics-only"] } });
    const reply = await core.client.call("getDoctor", {});
    if (!reply.ok) throw new Error("Doctor could not read this Core's diagnostics.");
    const report = DoctorReport.parse(reply.value); process.stdout.write(args.json ? JSON.stringify(report) + "\n" : formatDoctor(report)); return doctorExitCode(report);
  } catch { process.stderr.write(controller.signal.aborted ? "Doctor cancelled.\n" : "Doctor is unavailable. Check Core compatibility and workspace access.\n"); return controller.signal.aborted ? 130 : 2; }
  finally { process.off("SIGINT", cancel); process.off("SIGTERM", cancel); await core?.close(); }
}
