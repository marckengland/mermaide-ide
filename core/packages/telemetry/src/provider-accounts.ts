import { z } from "zod";
import { BalanceValues, type BalanceAdapter, type RateWindow } from "@mermaide/protocol";
const count = (text: string | null) => text !== null && /^\d+(?:\.\d+)?$/.test(text) && Number.isFinite(Number(text)) ? Number(text) : null;
function duration(text: string): number | null {
  const units: Record<string, number> = { ms: 1, s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 };
  let index = 0, total = 0; const seen = new Set<string>();
  for (const match of text.matchAll(/(\d+(?:\.\d+)?)(ms|s|m|h|d)/g)) {
    if (match.index !== index || seen.has(match[2]!)) return null;
    seen.add(match[2]!); index += match[0].length; total += Number(match[1]) * units[match[2]!]!;
  }
  return index === text.length && total > 0 && Number.isFinite(total) && total <= 86_400_000 ? total : null;
}
/** Keep only documented counters. Raw headers, request IDs and credentials are never retained. */
export function parseRateWindows(raw: Record<string, string | undefined> | Headers, at: number): RateWindow[] {
  if (!Number.isFinite(at)) return [];
  const headers = raw instanceof Headers ? raw : new Headers(Object.entries(raw).filter((entry): entry is [string, string] => typeof entry[1] === "string"));
  const windows: RateWindow[] = [];
  const take = (kind: RateWindow["kind"], prefix: "openai" | "anthropic") => {
    const key = prefix === "openai" ? `x-ratelimit-limit-${kind}` : `anthropic-ratelimit-${kind}-limit`;
    const limit = count(headers.get(key)), remaining = count(headers.get(prefix === "openai" ? `x-ratelimit-remaining-${kind}` : `anthropic-ratelimit-${kind}-remaining`)), reset = headers.get(prefix === "openai" ? `x-ratelimit-reset-${kind}` : `anthropic-ratelimit-${kind}-reset`);
    if (limit === null || limit <= 0 || remaining === null || remaining > limit || !reset) return;
    const interval = prefix === "openai" ? duration(reset) : null;
    const resetAt = prefix === "openai" ? interval === null ? NaN : at + interval : /^\d{4}-\d{2}-\d{2}T.*(?:Z|[+-]\d{2}:\d{2})$/.test(reset) ? Date.parse(reset) : NaN;
    if (!Number.isFinite(resetAt) || resetAt <= at || resetAt > at + 86_400_000) return;
    windows.push({ kind, limit, remaining, observedAt: new Date(at).toISOString(), resetAt: new Date(resetAt).toISOString(), expiresAt: new Date(Math.min(resetAt, at + 300_000)).toISOString() });
  };
  for (const kind of ["requests", "tokens", "project-tokens"] as const) take(kind, "openai");
  for (const kind of ["requests", "tokens", "input-tokens", "output-tokens"] as const) take(kind, "anthropic");
  return windows;
}
export function rateLimited(windows: readonly RateWindow[], at: number): boolean {
  return windows.some(window => at >= Date.parse(window.observedAt) && at < Date.parse(window.expiresAt) && at < Date.parse(window.resetAt) && window.remaining / window.limit < 0.1);
}
const money = z.union([z.number().finite(), z.string().regex(/^-?\d+(?:\.\d+)?$/).transform(Number)]).refine(value => Number.isFinite(value) && Math.abs(value) <= 1e12);
/** Reported account values only; never infer currencies or recompute a vendor's cash/voucher rule. */
export function parseProviderBalance(adapter: BalanceAdapter, raw: unknown): BalanceValues {
  if (adapter === "deepseek") {
    const value = z.object({ is_available: z.boolean(), balance_infos: z.array(z.object({ currency: z.enum(["USD", "CNY"]), total_balance: money, granted_balance: money, topped_up_balance: money })).min(1).max(10) }).parse(raw);
    if (new Set(value.balance_infos.map(row => row.currency)).size !== value.balance_infos.length) throw new Error("Duplicate balance currencies.");
    return BalanceValues.parse({ available: value.is_available, balances: value.balance_infos.map(row => ({ currency: row.currency, available: row.total_balance, granted: row.granted_balance, purchased: row.topped_up_balance })) });
  }
  if (adapter === "openrouter") {
    const value = z.object({ data: z.object({ total_credits: money, total_usage: money }) }).parse(raw).data;
    if (value.total_credits < 0 || value.total_usage < 0) throw new Error("Invalid account credit counters.");
    return BalanceValues.parse({ available: value.total_credits > value.total_usage, balances: [{ currency: "USD", available: value.total_credits - value.total_usage, purchased: value.total_credits, used: value.total_usage }] });
  }
  const value = z.object({ code: z.literal(0), status: z.literal(true), data: z.object({ available_balance: money, voucher_balance: money, cash_balance: money }) }).parse(raw).data;
  if (value.voucher_balance < 0) throw new Error("Invalid voucher balance.");
  return BalanceValues.parse({ available: value.available_balance > 0, balances: [{ currency: "USD", available: value.available_balance, granted: value.voucher_balance, purchased: value.cash_balance }] });
}
