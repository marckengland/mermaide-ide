import { DoctorReport, err, ok, type Result, type SupportPreview, type SupportDownload } from "@mermaide/protocol";
import type { EngineError } from "@mermaide/engine";
import { createDoctorRuntime, type DoctorRuntimeOptions } from "./runtime.ts";
import { DoctorLogs } from "./logs.ts";
import { DoctorSupport } from "./support.ts";

export function createDoctorService(options: { runtime: DoctorRuntimeOptions; root: string; base: string; signal: AbortSignal }) {
  const runtime = createDoctorRuntime(options.runtime); let logs: DoctorLogs | undefined, active: Promise<DoctorReport> | undefined;
  try { logs = new DoctorLogs({ root: options.root, base: options.base }); logs.record({ event: "core_started", pass: 0, warn: 0, fail: 0, complete: true }); } catch { logs = undefined; }
  const report = async (): Promise<DoctorReport> => {
    if (options.signal.aborted) throw new Error("Doctor is stopping.");
    if (active) return active;
    active = (async () => {
      const signal = AbortSignal.any([options.signal, AbortSignal.timeout(20_000)]), value = await runtime.run(signal);
      try { logs?.record({ event: "doctor_finished", pass: value.checks.filter(check => check.status === "pass").length, warn: value.checks.filter(check => check.status === "warn").length, fail: value.checks.filter(check => check.status === "fail").length, complete: value.complete }); } catch { logs = undefined; }
      if (!logs) value.checks.push({ id: "diagnostic.logs", category: "version", label: "Diagnostic log storage", status: "warn", code: "unavailable", fix: "Review private Core data-directory access. Support collection omits unavailable diagnostic logs." });
      return DoctorReport.parse(value);
    })();
    try { return await active; } finally { active = undefined; }
  };
  const support = new DoctorSupport({ report, configuration: runtime.configuration, logs: { files: () => logs?.files() ?? [] } });
  const safely = async <T>(work: () => T | Promise<T>, message: string, kind: "unavailable" | "invalid_input" = "unavailable"): Promise<Result<T, EngineError>> => {
    if (options.signal.aborted) return err({ kind: "unavailable", message: "Doctor is stopping." });
    try { return ok(await work()); } catch { return err({ kind, message }); }
  };
  return {
    report: () => safely(report, "Doctor could not complete this report."),
    prepare: (): Promise<Result<SupportPreview, EngineError>> => safely(() => support.prepare(), "Support collection is unavailable. Check configuration and private data-directory access."),
    download: (id: string, digest: string): Promise<Result<SupportDownload, EngineError>> => safely(() => support.download(id, digest), "Support preview expired or changed. Review a new preview before saving.", "invalid_input"),
  };
}
