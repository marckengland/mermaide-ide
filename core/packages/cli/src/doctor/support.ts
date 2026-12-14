import { createHash, randomBytes } from "node:crypto";
import { DoctorReport, SupportDownload, SupportPreview } from "@mermaide/protocol";
import type { DoctorConfiguration } from "./runtime.ts";
import type { DoctorLogs } from "./logs.ts";
import { supportZip } from "./zip.ts";

const digest = (bytes: string | Buffer) => createHash("sha256").update(bytes).digest("hex");
const boundedCount = (value: number) => Number.isSafeInteger(value) && value >= 0 ? Math.min(value, 100_000) : 0;
const summary = (config: DoctorConfiguration) => ({
  version: 1, connectors: { total: boundedCount(config.connectors.length), invalid: boundedCount(config.connectors.filter(item => item.problems > 0).length) },
  hooks: { total: boundedCount(config.hooks.count), invalid: boundedCount(config.hooks.problems) },
  mcp: Object.fromEntries(["connected", "disabled", "failed", "needs_auth", "connecting"].map(state => [state, boundedCount(config.mcp.filter(item => item.state === state).length)])),
  items: Object.fromEntries(["agent", "skill", "steering", "hook", "command", "pearl", "permission"].map(kind => [kind, boundedCount(config.kinds[kind] ?? 0)])),
  omissions: ["Raw log messages, configuration values, source files, prompts, paths, endpoint URLs and credential identifiers are excluded."],
});

export class DoctorSupport {
  readonly #options: { report: () => Promise<DoctorReport>; configuration: () => DoctorConfiguration; logs: Pick<DoctorLogs, "files">; clock?: () => number };
  readonly #previews = new Map<string, { preview: SupportPreview; bytes: Buffer }>();
  constructor(options: { report: () => Promise<DoctorReport>; configuration: () => DoctorConfiguration; logs: Pick<DoctorLogs, "files">; clock?: () => number }) { this.#options = options; }
  #now() { return (this.#options.clock ?? Date.now)(); }
  #prune() { for (const [id, saved] of this.#previews) if (Date.parse(saved.preview.expiresAt) <= this.#now()) this.#previews.delete(id); }

  async prepare(): Promise<SupportPreview> {
    this.#prune(); const report = DoctorReport.parse(await this.#options.report());
    const projected = { version: report.version, at: report.at, complete: report.complete, checks: report.checks.map(({ id, category, status, code }) => ({ id, category, status, code })) };
    const files = [{ name: "doctor.json", contents: JSON.stringify(projected, null, 2) + "\n" }, { name: "config.json", contents: JSON.stringify(summary(this.#options.configuration()), null, 2) + "\n" }, ...this.#options.logs.files()];
    const bytes = supportZip(files), preview = SupportPreview.parse({ id: "sup_" + randomBytes(16).toString("hex"), digest: digest(JSON.stringify(files)), expiresAt: new Date(this.#now() + 5 * 60_000).toISOString(), files });
    while (this.#previews.size >= 4) this.#previews.delete(this.#previews.keys().next().value!);
    this.#previews.set(preview.id, { preview: structuredClone(preview), bytes });
    return preview;
  }

  download(id: string, reviewedDigest: string): SupportDownload {
    this.#prune(); const saved = this.#previews.get(id);
    if (!saved || saved.preview.digest !== reviewedDigest) throw new Error("Support preview expired or does not match the reviewed files. Review a new preview.");
    return SupportDownload.parse({ fileName: "mermaide-support.zip", sha256: digest(saved.bytes), base64: saved.bytes.toString("base64") });
  }
}
