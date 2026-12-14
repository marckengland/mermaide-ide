import { CrewStatus } from "./crew.ts";
import { z } from "zod";
import { SpecRoot, SpecTaskId, SpecIdSchema, ModelRef } from "./schemas.ts";
import { WorktreeId } from "./worktrees.ts";

export const BoardId = z.string().regex(/^(?:bd|wt|cr)_[a-f0-9]{32}$/);
export const BoardActivity = z.object({
  kind: z.enum(["idle", "working", "tool", "permission", "question", "budget", "verification", "disconnected"]),
  operation: z.string().regex(/^[A-Za-z0-9_.:-]{1,100}$/).nullable(),
  silentMs: z.number().int().nonnegative(), stalled: z.boolean(), episode: z.number().int().nonnegative(),
}).strict();
export type BoardActivity = z.infer<typeof BoardActivity>;
export const BoardCard = z.object({
  id: BoardId, source: z.object({ kind: z.enum(["mermaide", "external", "crew", "terminal"]), name: z.string().min(1).max(200) }).strict(),
  column: z.enum(["queued", "working", "waiting", "review", "done"]),
  spec: z.string().min(1).max(100), root: SpecRoot.nullable(), task: z.string().min(1).max(100),
  worktreeId: WorktreeId.nullable(), branch: z.string().max(4096).nullable(),
  model: z.string().max(200).nullable(), cost: z.object({ usd: z.number().nonnegative().finite().nullable(), complete: z.boolean() }).strict(),
  elapsedMs: z.number().int().nonnegative(), activity: BoardActivity,
  reason: z.string().max(1000).nullable(), executionKey: z.uuid().nullable(),
  canOpen: z.boolean(), canStop: z.boolean(), canReview: z.boolean(), canMerge: z.boolean(),
}).strict().meta({ id: "BoardCard" });
export type BoardCard = z.infer<typeof BoardCard>;
export const BoardCandidate = z.object({ spec: z.string().min(1).max(100), root: SpecRoot, tasks: z.array(z.object({ id: z.string().min(1).max(100), title: z.string().max(1000) }).strict()).max(1000) }).strict();
export type BoardCandidate = z.infer<typeof BoardCandidate>;
export const BoardSnapshot = z.object({ epoch: z.uuid(), revision: z.number().int().nonnegative(), cards: z.array(BoardCard).max(1000), candidates: z.array(BoardCandidate).max(1000), problem: z.string().max(1000).nullable(), crew:CrewStatus.optional(), extensionProblems:z.array(z.string().max(1000)).max(1000).optional() }).strict().meta({ id: "BoardSnapshot" });
export type BoardSnapshot = z.infer<typeof BoardSnapshot>;
export const BoardQueueRequest = z.object({ spec: SpecIdSchema, root: SpecRoot, tasks: z.array(SpecTaskId).min(1).max(50), model: ModelRef.optional(), independent: z.literal(true) }).strict().refine(value => new Set(value.tasks).size === value.tasks.length, "Select each task once.").meta({ id: "BoardQueueRequest" });
export type BoardQueueRequest = z.infer<typeof BoardQueueRequest>;
export const BoardParams = z.object({ id: BoardId }).strict();
export const BoardStopRequest = z.object({ operationKey: z.uuid() }).strict();
export const BoardNativeAction = z.object({ id: BoardId, action: z.enum(["open", "review", "merge"]) }).strict();
export type BoardNativeAction = z.infer<typeof BoardNativeAction>;
export const BoardInputQuery = z.object({ root: SpecRoot, task: SpecTaskId }).strict();
export const BoardInputIdentity = z.object({ inputHash: z.string().regex(/^[a-f0-9]{64}$/) }).strict();
