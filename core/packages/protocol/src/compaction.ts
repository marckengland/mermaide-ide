import { z } from "zod";
import { SessionId, SpecSha256, TodoItem } from "./schemas.ts";

const identifiers = z.array(z.string().min(1).max(256)).max(20_000);
export const CompactionProtectedState = z.object({
  version: SpecSha256,
  authorityVersion: z.string().min(1).max(256),
  taskIds: identifiers,
  requirementIds: identifiers,
  userConstraints: z.array(z.string().min(1).max(100_000)).max(2000),
  todos: z.array(TodoItem.strict()).max(2000),
  pendingApprovals: z.array(z.object({ id: z.string().min(1).max(256), toolCallId: z.string().min(1).max(256), summary: z.string().max(20_000) }).strict()).max(2000),
  changedFiles: z.array(z.object({ path: z.string().min(1).max(4096), diff: z.string().max(1_000_000) }).strict()).max(20_000),
  readOnlyFiles: z.array(z.string().min(1).max(4096)).max(20_000),
  unresolvedErrors: z.array(z.string().min(1).max(100_000)).max(2000),
  artifactIds: identifiers,
}).strict().meta({ id: "CompactionProtectedState" });
export type CompactionProtectedState = z.infer<typeof CompactionProtectedState>;

export const CompactionCandidate = z.object({ summary: z.string().min(1).max(160_000).refine((text) => text.trim().length > 0), protected: CompactionProtectedState, retainedArtifactIds: identifiers }).strict().meta({ id: "CompactionCandidate" });
export type CompactionCandidate = z.infer<typeof CompactionCandidate>;
export const CompactionOutcome = z.enum(["committed", "invalid", "growing", "protected_state_changed", "source_changed", "superseded", "cancelled"]);
export type CompactionOutcome = z.infer<typeof CompactionOutcome>;
export const CompactionReceipt = z.object({
  version: z.literal(1), id: z.string().regex(/^cmp_[a-f0-9-]{36}$/), sessionId: SessionId, revision: z.number().int().nonnegative(),
  sourceSpanIds: z.array(z.string().min(1).max(512)).max(100_000), protectedStateVersion: SpecSha256,
  beforeTokens: z.number().int().nonnegative(), afterTokens: z.number().int().nonnegative(), retainedArtifactIds: identifiers,
  outcome: CompactionOutcome, reason: z.string().max(2000).nullable(), at: z.iso.datetime(),
}).strict().meta({ id: "CompactionReceipt" });
export type CompactionReceipt = z.infer<typeof CompactionReceipt>;
