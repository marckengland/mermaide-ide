import { z } from "zod";

export const DoctorCategory = z.enum(["provider", "keychain", "sandbox", "graph", "mcp", "connector", "hook", "version", "audit"]);
export type DoctorCategory = z.infer<typeof DoctorCategory>;
export const DoctorOutcome = z.object({ status: z.enum(["pass", "warn", "fail"]), code: z.enum(["ok", "not_configured", "unreachable", "denied", "unsupported", "invalid", "disabled", "unavailable", "incompatible", "timeout", "cancelled", "error"]) }).strict();
export type DoctorOutcome = z.infer<typeof DoctorOutcome>;
export const DoctorCheck = DoctorOutcome.extend({ id: z.string().regex(/^[a-z0-9][a-z0-9._-]{0,100}$/), category: DoctorCategory, label: z.string().min(1).max(160), fix: z.string().min(1).max(512) }).strict();
export type DoctorCheck = z.infer<typeof DoctorCheck>;
export const DoctorReport = z.object({ version: z.literal(1), at: z.iso.datetime(), complete: z.boolean(), checks: z.array(DoctorCheck).max(128) }).strict().meta({ id: "DoctorReport" });
export type DoctorReport = z.infer<typeof DoctorReport>;
export const SupportFile = z.object({ name: z.string().regex(/^(?:doctor|config)\.json$|^logs\/\d{4}-\d{2}-\d{2}\.json$/), contents: z.string().max(256 * 1024) }).strict();
export type SupportFile = z.infer<typeof SupportFile>;
export const SupportPreview = z.object({ id: z.string().regex(/^sup_[a-f0-9]{32}$/), digest: z.string().regex(/^[a-f0-9]{64}$/), expiresAt: z.iso.datetime(), files: z.array(SupportFile).min(2).max(9) }).strict().meta({ id: "SupportPreview" });
export type SupportPreview = z.infer<typeof SupportPreview>;
export const SupportParams = SupportPreview.pick({ id: true });
export const SupportConfirmation = SupportPreview.pick({ digest: true });
export const SupportDownload = z.object({ fileName: z.literal("mermaide-support.zip"), sha256: z.string().regex(/^[a-f0-9]{64}$/), base64: z.string().max(2 * 1024 * 1024) }).strict().meta({ id: "SupportDownload" });
export type SupportDownload = z.infer<typeof SupportDownload>;
