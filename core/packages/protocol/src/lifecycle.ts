import { z } from "zod";

export const StorageCategory = z.enum(["sessions", "telemetry", "snapshots", "tool_output", "code_graph", "docs_cache", "agents"]);
export type StorageCategory = z.infer<typeof StorageCategory>;
const bytes = z.number().int().nonnegative().safe();
const age = z.number().int().min(0).max(365_000).nullable();
export const RetentionPolicy = z.object({
  version: z.literal(1), revision: bytes, sessionsDays: age, telemetryDays: age,
  snapshots: z.object({ count: bytes, days: age, maxBytes: bytes }).strict(), toolOutputDays: age, docsCacheDays: age,
}).strict();
export type RetentionPolicy = z.infer<typeof RetentionPolicy>;
export const RetentionPatch = RetentionPolicy.omit({ version: true, revision: true }).partial().strict();
export const StorageUsage = z.object({ category: StorageCategory.nullable(), status: z.enum(["ready", "unavailable"]), bytes: bytes.nullable(), logicalBytes: bytes.nullable(), knownBytes: bytes, files: bytes, links: bytes }).strict();
export const StorageSummary = z.object({
  categories: z.array(StorageUsage.extend({ category: StorageCategory })).length(7), other: StorageUsage.extend({ category: z.null() }),
  complete: z.boolean(), totalBytes: bytes.nullable(), totalLogicalBytes: bytes.nullable(), allocation: z.enum(["allocated-files", "logical-estimate"]),
}).strict();
export type StorageSummary = z.infer<typeof StorageSummary>;

export const StorageReport = z.object({ summary: StorageSummary, retention: RetentionPolicy }).strict();
export const PutRetention = z.object({ expectedRevision: bytes, patch: RetentionPatch }).strict();
export const DataMaintenance = z.object({ active: z.boolean() }).strict();
