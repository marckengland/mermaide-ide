import { z } from "zod";

export const DecisionPointId = z.enum([
  "task_difficulty", "task_role", "steer_or_queue", "skill_select", "steering_auto",
  "goal_met", "loop_suspect", "escalation_hint", "tool_risk", "injection_flag",
  "memory_keep", "correction_detect", "compaction_keep", "monitor_trigger", "review_triage",
]);
export type DecisionPointId = z.infer<typeof DecisionPointId>;
export const DecisionMode = z.enum(["off", "shadow", "on"]);
export type DecisionMode = z.infer<typeof DecisionMode>;
const description = z.string().max(4000);
const name = z.string().min(1).max(200);
export const DecisionQuestion = z.discriminatedUnion("type", [
  z.object({ type: z.literal("yesno"), instructions: description, criteria: z.object({ true: description.optional(), false: description.optional() }).strict().optional() }).strict(),
  z.object({ type: z.literal("choice"), instructions: description, criteria: z.record(name, description.nullable()).refine(options => Object.keys(options).length >= 1 && Object.keys(options).length <= 255, "Use 1–255 choice options") }).strict(),
  z.object({ type: z.literal("score"), instructions: description, criteria: z.array(description).min(2).max(10) }).strict(),
]);
export type DecisionQuestion = z.infer<typeof DecisionQuestion>;
export const DecisionRequest = z.object({
  point: DecisionPointId,
  state: z.union([z.string(), z.record(z.string(), z.unknown())]),
  questions: z.record(name, DecisionQuestion).refine(questions => Object.keys(questions).length >= 1 && Object.keys(questions).length <= 20, "Use 1–20 named questions"),
}).strict();
export type DecisionRequest = z.infer<typeof DecisionRequest>;
export const DecisionValue = z.union([z.boolean(), z.string().max(200), z.number().finite()]);
export type DecisionValue = z.infer<typeof DecisionValue>;
export const DecisionAnswer = z.object({
  type: z.enum(["yesno", "choice", "score"]),
  probabilities: z.record(name, z.number().finite().min(0).max(1)),
  confidence: z.number().finite().min(0).max(1),
  value: DecisionValue,
}).strict();
export type DecisionAnswer = z.infer<typeof DecisionAnswer>;

export const DecisionId = z.string().regex(/^dec_[0-9a-f]{32}$/);
export const DecisionReason = z.enum(["off", "shadow", "timeout", "cancelled", "error", "invalid", "low_confidence", "local_only", "unsafe", "capacity", "storage_unavailable"]);
export const DecisionTemperatureFit = z.object({
  temperature: z.number().finite().min(0.05).max(20), sampleCount: z.number().int().min(200).max(2000),
  trainCount: z.number().int().positive(), validationCount: z.number().int().min(40),
  lossBefore: z.number().finite().nonnegative(), lossAfter: z.number().finite().nonnegative(),
}).strict().superRefine((fit, ctx) => {
  if (fit.trainCount + fit.validationCount !== fit.sampleCount || fit.lossAfter >= fit.lossBefore) ctx.addIssue({ code: "custom", message: "Calibration needs separate fitting/validation counts and improved held-out loss" });
});
export type DecisionTemperatureFit = z.infer<typeof DecisionTemperatureFit>;
export const ProbabilityEvidence = z.object({
  source: z.enum(["stated", "token-logprobs", "backend"]),
  calibration: z.enum(["uncalibrated", "temperature", "backend"]),
  temperature: z.number().finite().min(0.05).max(20).optional(),
  sampleCount: z.number().int().min(200).optional(),
  trainCount: z.number().int().positive().optional(), validationCount: z.number().int().positive().optional(),
  lossBefore: z.number().finite().nonnegative().optional(), lossAfter: z.number().finite().nonnegative().optional(),
  rawProbabilities: z.record(name, z.number().finite().min(0).max(1)).optional(),
}).strict().superRefine((evidence, ctx) => {
  if (evidence.calibration !== "temperature") return;
  const { temperature, sampleCount, trainCount, validationCount, lossBefore, lossAfter } = evidence;
  if (!evidence.rawProbabilities || !DecisionTemperatureFit.safeParse({ temperature, sampleCount, trainCount, validationCount, lossBefore, lossAfter }).success) ctx.addIssue({ code: "custom", message: "Temperature evidence requires original probabilities and a validated held-out fit" });
});
export type ProbabilityEvidence = z.infer<typeof ProbabilityEvidence>;
const values = z.record(name, DecisionValue);
const digest = z.string().regex(/^[0-9a-f]{64}$/);
export const DecisionRecord = z.object({
  id: DecisionId, point: DecisionPointId, mode: DecisionMode,
  workspaceHash: name, sessionId: name, turnId: name, messageId: name.nullable(), atMs: z.number().int().nonnegative(),
  backend: name, model: name.nullable(), backendIdentity: digest.optional(), state: z.string().max(32_000), stateHash: digest, schemaHash: digest, inputHash: digest.optional(), inputSchemaHash: digest.optional(),
  questions: z.record(name, DecisionQuestion),
  prediction: z.record(name, DecisionAnswer).nullable(), fallback: values, effective: values,
  provenance: z.record(name, ProbabilityEvidence), reason: DecisionReason.nullable(), questionReasons: z.record(name, DecisionReason.nullable()).optional(),
  acted: z.boolean(), latencyMs: z.number().int().nonnegative(), cached: z.boolean(), permission: z.enum(["allow", "ask", "deny"]).optional(),
}).strict();
export type DecisionRecord = z.infer<typeof DecisionRecord>;
export const DecisionSetting = z.object({ point: DecisionPointId, mode: DecisionMode, timeoutMs: z.number().int().min(1).max(10_000), revision: z.number().int().nonnegative() }).strict();
export type DecisionSetting = z.infer<typeof DecisionSetting>;
export const PutDecisionSettingRequest = z.object({ point: DecisionPointId, mode: DecisionMode, timeoutMs: z.number().int().min(1).max(10_000).optional(), expectedRevision: z.number().int().nonnegative() }).strict();
export const DecisionFeedback = z.object({ questionId: name, source: z.enum(["user", "outcome"]), verdict: z.boolean().nullable(), correctLabel: name.nullable(), revision: z.number().int().positive(), atMs: z.number().int().nonnegative() }).strict();
export type DecisionFeedback = z.infer<typeof DecisionFeedback>;
export const DecisionFeedbackRequest = z.object({ sessionId: name, messageId: name.nullable(), questionId: name, verdict: z.boolean().nullable(), correctLabel: name.nullable().optional(), expectedRevision: z.number().int().nonnegative() }).strict();
export const DecisionWithFeedback = DecisionRecord.extend({ feedback: z.array(DecisionFeedback).max(40) });
export type DecisionWithFeedback = z.infer<typeof DecisionWithFeedback>;
export const DecisionPage = z.object({ records: z.array(DecisionWithFeedback).max(100), nextCursor: z.string().max(512).nullable() }).strict();
export type DecisionPage = z.infer<typeof DecisionPage>;
export const DecisionListQuery = z.object({ point: DecisionPointId.optional(), sessionId: name.optional(), limit: z.coerce.number().int().min(1).max(100).optional(), cursor: z.string().min(1).max(512).optional() }).strict();
export const DecisionMetric = z.object({
  point: DecisionPointId, decisions: z.number().int().nonnegative(), predictedQuestions: z.number().int().nonnegative(),
  labeled: z.number().int().nonnegative(), correct: z.number().int().nonnegative(), accuracy: z.number().min(0).max(1).nullable(),
  agreed: z.number().int().nonnegative(), agreement: z.number().min(0).max(1).nullable(), failed: z.number().int().nonnegative(),
  confidenceHistogram: z.array(z.object({ from: z.number(), to: z.number(), count: z.number().int().nonnegative() }).strict()).length(10),
  userLabeled: z.number().int().nonnegative(), outcomeLabeled: z.number().int().nonnegative(), eligibleLabels: z.number().int().nonnegative(),
}).strict();
export type DecisionMetric = z.infer<typeof DecisionMetric>;
export const DecisionMetrics = z.object({ points: z.array(DecisionMetric).max(15) }).strict();
export type DecisionMetrics = z.infer<typeof DecisionMetrics>;
export const DecisionPointDescriptor = z.object({
  id: DecisionPointId, title: z.string().max(200), data: z.string().max(4000), fallback: z.string().max(2000),
  threshold: z.number().min(0).max(1), statistic: z.enum(["confidence", "positiveProbability"]),
  stateCap: z.number().int().positive().max(64_000), timeoutMs: z.number().int().min(1).max(10_000), shadowOnly: z.boolean(),
}).strict();
export const DecisionSettingsReport = z.object({ points: z.array(DecisionPointDescriptor).max(15), settings: z.array(DecisionSetting).max(15) }).strict();
export type DecisionSettingsReport = z.infer<typeof DecisionSettingsReport>;
export const PutDecisionSettingResponse = z.object({ setting: DecisionSetting }).strict();
export const DecisionFeedbackResponse = z.object({ feedback: DecisionFeedback }).strict();
export const DecisionParams = z.object({ id: DecisionId }).strict();
