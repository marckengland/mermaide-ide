import { z } from "zod";
import { ModelRef, SessionId, TurnId } from "./schemas.ts";

const count = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
export const RoutingTaskClass = z.string().regex(/^[a-z][a-z0-9-]*:(?:task|bugfix|vibe|subagent):[SML]$/).max(150);
export const RoutingScorecardCounts = z.object({ model: ModelRef, taskClass: RoutingTaskClass, attempts: count, verified: count, passes: count, overrides: count, samples: count, agreements: count }).strict();
export type RoutingScorecardCounts = z.infer<typeof RoutingScorecardCounts>;
export const RoutingObservationInput = z.object({ id: z.string().min(1).max(300), sessionId: SessionId, turnId: TurnId, model: ModelRef, taskClass: RoutingTaskClass, sampled: z.boolean(), at: z.iso.datetime() }).strict();
export type RoutingObservationInput = z.infer<typeof RoutingObservationInput>;
export const RoutingObservation = RoutingObservationInput.extend({
  verification: z.enum(["passed", "failed"]).nullable(), overridden: z.boolean(),
  review: z.enum(["not-sampled", "pending", "claimed", "agreed", "disagreed", "failed"]),
  reviewer: ModelRef.nullable(), contextHash: z.string().regex(/^[a-f0-9]{64}$/).nullable(), claim: z.string().nullable(),
}).strict();
export type RoutingObservation = z.infer<typeof RoutingObservation>;

export const AutoRoutingSettings = z.object({
  auto: z.boolean(), cacheAware: z.boolean(),
  escalateAfterFailures: z.number().int().positive(), maxFilesBeforeEscalate: z.number().int().positive(),
  reviewSampleRate: z.number().min(0).max(1), minimumAgreementSamples: z.number().int().min(20).max(10000), minimumAgreement: z.number().min(0.85).max(1),
}).strict();
export type AutoRoutingSettings = z.infer<typeof AutoRoutingSettings>;
export const PutRouting = z.object({ revision: z.string().regex(/^[a-f0-9]{64}$/).nullable(), settings: AutoRoutingSettings }).strict();
export type PutRouting = z.infer<typeof PutRouting>;
export const RoutingScorecardRow = RoutingScorecardCounts.extend({ lowerBound: z.number().min(0).max(1), trusted: z.boolean() });
export const RoutingReport = z.object({
  revision: PutRouting.shape.revision, user: AutoRoutingSettings, effective: AutoRoutingSettings,
  sources: z.record(z.string(), z.enum(['user', 'workspace'])), rows: z.array(RoutingScorecardRow).max(1000), truncated: z.boolean(),
}).strict();
export type RoutingReport = z.infer<typeof RoutingReport>;
export interface AutoRoutingPort { get(): Promise<RoutingReport>; put(input: PutRouting): Promise<RoutingReport> }
