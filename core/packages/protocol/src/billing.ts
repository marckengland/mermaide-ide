import { z } from "zod";
import { ModelRef } from "./schemas.ts";
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const column = z.string().min(1).max(200);
export const BillingSource = z.object({
  format: z.enum(["anthropic", "openai", "openrouter"]), provider: z.string().regex(/^[a-z0-9][a-z0-9._-]{0,63}$/),
  scope: z.enum(["all", "workspace"]), from: day, to: day, basis: z.enum(["billed", "estimated"]),
  columns: z.object({ date: column.nullable(), model: column.nullable(), cost: column, currency: column.nullable() }).strict(),
  modelMap: z.record(z.string().max(200), ModelRef.nullable()).optional(), csv: z.string().min(1).max(524288),
}).strict();
export type BillingSource = z.infer<typeof BillingSource>;
export const BilledGroup = z.object({ day: day.nullable(), model: ModelRef.nullable(), billedUsd: z.number().finite() }).strict();
export type BilledGroup = z.infer<typeof BilledGroup>;
export const BillingComparison = BilledGroup.extend({ computedUsd: z.number().finite().nonnegative(), complete: z.boolean(), calls: z.number().int().nonnegative(), callIds: z.array(z.string()).max(200), omittedCalls: z.number().int().nonnegative(), differenceUsd: z.number().finite(), differencePercent: z.number().finite().nullable(), status: z.enum(["match", "difference", "inconclusive"]) }).strict();
export type BillingComparison = z.infer<typeof BillingComparison>;
export const BillingPreview = z.object({ approvalHash: z.string().regex(/^[a-f0-9]{64}$/), sourceHash: z.string().regex(/^[a-f0-9]{64}$/), workspaceHash: z.string().regex(/^[a-f0-9]{32}$/).nullable(), provider: BillingSource.shape.provider, format: BillingSource.shape.format, scope: BillingSource.shape.scope, from: day, to: day, basis: BillingSource.shape.basis, granularity: z.enum(["day", "period"]), rows: z.array(BillingComparison).max(1000), notices: z.array(z.string()).max(20) }).strict();
export type BillingPreview = z.infer<typeof BillingPreview>;
export const BillingImport = BillingPreview.extend({ id: z.string().regex(/^bil_[a-f0-9]{32}$/), importedAt: z.iso.datetime() }).strict();
export type BillingImport = z.infer<typeof BillingImport>;
export const ConfirmBillingImport = z.object({ source: BillingSource, approvalHash: BillingPreview.shape.approvalHash }).strict();
export const BillingImports = z.object({ imports: z.array(BillingImport).max(100), truncated: z.boolean() }).strict();

export const BalanceAdapter = z.enum(["openrouter", "deepseek", "moonshot"]);
export type BalanceAdapter = z.infer<typeof BalanceAdapter>;
export const BalanceAmount = z.object({ currency: z.enum(["USD", "CNY"]), available: z.number().finite(), granted: z.number().finite().optional(), purchased: z.number().finite().optional(), used: z.number().finite().optional() }).strict();
export const BalanceValues = z.object({ available: z.boolean().nullable(), balances: z.array(BalanceAmount).max(10) }).strict();
export type BalanceValues = z.infer<typeof BalanceValues>;
export const RateWindow = z.object({ kind: z.enum(["requests", "tokens", "input-tokens", "output-tokens", "project-tokens"]), limit: z.number().positive().finite(), remaining: z.number().nonnegative().finite(), observedAt: z.iso.datetime(), resetAt: z.iso.datetime(), expiresAt: z.iso.datetime() }).strict();
export type RateWindow = z.infer<typeof RateWindow>;

export const AccountIdentity = z.object({ providerIdentity: z.string().regex(/^[a-f0-9]{64}$/), modelIdentity: z.string().regex(/^[a-f0-9]{64}$/) }).strict();
export type AccountIdentity = z.infer<typeof AccountIdentity>;
export const RateObservation = AccountIdentity.extend({ model: ModelRef, observedAt: z.iso.datetime(), windows: z.array(RateWindow).max(10) }).strict();
export type RateObservation = z.infer<typeof RateObservation>;

const credentialRef = z.string().regex(/^billing:[a-zA-Z0-9._-]{1,100}$/).nullable();
export const BalanceConfiguration = z.object({ provider: BillingSource.shape.provider, adapter: BalanceAdapter, credentialRef }).strict();
export type BalanceConfiguration = z.infer<typeof BalanceConfiguration>;
export const BalanceObservation = BalanceValues.extend({ observedAt: z.iso.datetime(), expiresAt: z.iso.datetime() }).strict();
export type BalanceObservation = z.infer<typeof BalanceObservation>;
export const OtlpConfiguration = z.object({ enabled: z.boolean(), endpoint: z.string().max(2048).nullable(), credentialRef, intervalSeconds: z.number().int().min(60).max(86400) }).strict().superRefine((value,ctx) => {
  if (!value.endpoint) { if(value.enabled) ctx.addIssue({code:'custom',message:'An enabled exporter requires an endpoint.'}); return; }
  try { const url = new URL(value.endpoint); if (!['https:','http:'].includes(url.protocol) || url.username || url.password || url.search || url.hash || !url.pathname.endsWith('/v1/metrics')) throw Error(); if(url.protocol === 'http:' && !['localhost','127.0.0.1','[::1]'].includes(url.hostname)) throw Error(); }
  catch { ctx.addIssue({code:'custom',message:'Use an HTTPS metrics endpoint without credentials/query/fragment, or loopback HTTP, ending in /v1/metrics.'}); }
});
export const BillingConfiguration = z.object({ revision: z.number().int().nonnegative(), balances: z.array(BalanceConfiguration).max(20), otlp: OtlpConfiguration }).strict().superRefine((value,ctx)=>{ if(new Set(value.balances.map(v=>v.provider)).size!==value.balances.length)ctx.addIssue({code:'custom',message:'Choose one balance adapter per provider.'}); });
export type BillingConfiguration = z.infer<typeof BillingConfiguration>;
export const PutBillingConfiguration = z.object({ expectedRevision: z.number().int().nonnegative(), balances: BillingConfiguration.shape.balances, otlp: OtlpConfiguration }).strict();
export type PutBillingConfiguration = z.infer<typeof PutBillingConfiguration>;
export const BillingAccounts = z.object({
  accounts: z.array(z.object({ provider: BillingSource.shape.provider, adapter: BalanceAdapter, observation: BalanceObservation.nullable(), state: z.enum(['unknown','fresh','stale']), problem: z.string().max(300).nullable() }).strict()).max(20),
  rates: z.array(z.object({ model: ModelRef, windows: z.array(RateWindow).max(100), low: z.boolean() }).strict()).max(1000),
}).strict();
export type BillingAccounts = z.infer<typeof BillingAccounts>;
export const RefreshBalance = z.object({ provider: BillingSource.shape.provider, expectedRevision: z.number().int().nonnegative() }).strict();
export const OtlpExportRequest = z.object({ expectedRevision: z.number().int().nonnegative() }).strict();
export const OtlpExportResult = z.object({ exportedAt: z.iso.datetime(), calls: z.number().int().nonnegative(), metrics: z.number().int().nonnegative() }).strict();
export type OtlpExportResult = z.infer<typeof OtlpExportResult>;
export type BillingImports = z.infer<typeof BillingImports>;
