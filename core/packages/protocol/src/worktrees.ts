import { z } from "zod";

const hash = z.string().regex(/^[a-f0-9]{64}$/);
const commit = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/);
const label = z.string().min(1).max(4096);
const identity = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/).refine(value => !value.includes("..") && !value.endsWith(".") && !value.endsWith(".lock"), "Use a valid task or spec identity.");
export const WorktreeId = z.string().regex(/^wt_[a-f0-9]{32}$/);
export const WorktreeTaskParams = z.object({ id: WorktreeId }).strict();
export const WorktreeSettings = z.object({ concurrency: z.number().int().min(1).max(32), basePort: z.number().int().min(1024).max(65526) }).strict().meta({ id: "WorktreeSettings" });
export type WorktreeSettings = z.infer<typeof WorktreeSettings>;
export const WorktreePrepareRequest = z.object({ spec: identity, task: identity }).strict().meta({ id: "WorktreePrepareRequest" });
export type WorktreePrepareRequest = z.infer<typeof WorktreePrepareRequest>;
export const WorktreeTask = z.object({
  id: WorktreeId, spec: label, task: label, branch: label, base: commit, root: label.nullable(),
  status: z.enum(["queued", "creating", "ready", "in_review", "merging", "merged", "failed"]),
  portBase: z.number().int().min(1024).max(65526).nullable(),
  environment: z.record(z.string().regex(/^(?:PORT|MERMAIDE_PORT_BASE|MERMAIDE_PORT_[A-Z][A-Z0-9_]{0,49})$/), z.string().regex(/^\d{1,5}$/)),
  createdAt: z.iso.datetime(), error: z.string().max(4096).nullable(), mergedCommit: commit.nullable(),
}).strict().meta({ id: "WorktreeTask" });
export type WorktreeTask = z.infer<typeof WorktreeTask>;
export const WorktreeTaskResult = z.object({ task: WorktreeTask }).strict();
export const WorktreeInventory = z.object({ settings: WorktreeSettings, tasks: z.array(WorktreeTask).max(1000) }).strict().meta({ id: "WorktreeInventory" });
export type WorktreeInventory = z.infer<typeof WorktreeInventory>;
export const WorktreeFile = z.object({ path: label, status: z.enum(["A", "M", "D", "T"]), beforeMode: z.enum(["000000", "100644", "100755"]), afterMode: z.enum(["000000", "100644", "100755"]), before: commit, after: commit, binary: z.boolean() }).strict();
export const WorktreeReview = z.object({
  id: WorktreeId, reviewHash: hash, base: commit, sourceHead: commit, taskTree: commit,
  destinationHead: commit, destinationBranch: z.string().max(4096), sourceIndexHash: hash, destinationIndexHash: hash,
  files: z.array(WorktreeFile).max(500), patch: z.string().max(4 * 1024 * 1024),
  conflicts: z.array(label).max(500), overlaps: z.array(z.object({ id: WorktreeId, paths: z.array(label).max(500) }).strict()).max(1000),
  problems: z.array(z.string().max(4096)).max(100), canMerge: z.boolean(),
}).strict().meta({ id: "WorktreeReview" });
export type WorktreeReview = z.infer<typeof WorktreeReview>;
export const WorktreeMergeRequest = z.object({ reviewHash: hash, mode: z.enum(["merge", "squash"]), keep: z.boolean(), reviewed: z.literal(true) }).strict().meta({ id: "WorktreeMergeRequest" });
export type WorktreeMergeRequest = z.infer<typeof WorktreeMergeRequest>;
export const WorktreeMergeResult = z.object({ commit, retained: z.boolean(), cleanupReason: z.string().max(4096).nullable() }).strict().meta({ id: "WorktreeMergeResult" });
export type WorktreeMergeResult = z.infer<typeof WorktreeMergeResult>;
export const WorktreeRemoveRequest = z.object({ reviewHash: hash.optional(), reviewed: z.literal(true).optional() }).strict().refine(value => value.reviewHash === undefined || value.reviewed === true, "Cleanup requires review of the exact state.").meta({ id: "WorktreeRemoveRequest" });
export type WorktreeRemoveRequest = z.infer<typeof WorktreeRemoveRequest>;
export const WorktreeRemoveResult = z.object({ removed: z.boolean(), reason: z.string().max(4096).nullable() }).strict();
export type WorktreeRemoveResult = z.infer<typeof WorktreeRemoveResult>;
