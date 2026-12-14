import { z } from "zod";

export const BudgetScope = z.enum(["session", "spec", "day", "month"]);
const id = z.string().min(1).max(200);
const amount = z.number().finite().min(0).max(1_000_000);
const zone = z.string().min(1).max(100).refine(value => {
  try { new Intl.DateTimeFormat("en", { timeZone: value }); return true; } catch { return false; }
}, "Use a valid calendar timezone");
export const BudgetLimit = z.object({
  id, scope: BudgetScope, scopeRef: id.nullable(), workspaceHash: id.nullable(),
  timezone: zone, limitUsd: amount, revision: z.number().int().positive(), enabled: z.boolean(),
}).strict();
export type BudgetLimit = z.infer<typeof BudgetLimit>;
export const BudgetStatus = BudgetLimit.extend({
  period: id, spentUsd: z.number().finite().nonnegative(), reservedUsd: z.number().finite().nonnegative(),
  unresolvedCalls: z.number().int().nonnegative(), breaches: z.number().int().nonnegative(),
});
export type BudgetStatus = z.infer<typeof BudgetStatus>;
export const BudgetReport = z.object({ limits: z.array(BudgetStatus).max(1000) }).strict();
export const PutBudgetRequest = z.object({
  id: id.optional(), expectedRevision: z.number().int().positive().optional(),
  scope: BudgetScope, scopeRef: id.nullable().optional(), timezone: zone.optional(),
  limitUsd: amount, enabled: z.boolean().optional(),
}).strict().superRefine((value, ctx) => {
  const scoped = value.scope === "session" || value.scope === "spec";
  if (scoped !== Boolean(value.scopeRef)) ctx.addIssue({ code: "custom", message: "Only session/spec budgets require a scope reference" });
  if (value.id && !value.expectedRevision) ctx.addIssue({ code: "custom", message: "Updates require the current revision" });
});
export type PutBudgetRequest = z.infer<typeof PutBudgetRequest>;
export const PutBudgetResponse = z.object({ limit: BudgetLimit }).strict();
