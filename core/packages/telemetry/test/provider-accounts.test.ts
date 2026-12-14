import { expect, it } from "vitest";
import { parseRateWindows, rateLimited, parseProviderBalance } from "../src/provider-accounts.ts";
const at = Date.parse('2026-11-05T08:00:00.000Z');
it('uses fresh reported OpenAI windows with duration resets and a strict ten-percent boundary', () => {
  const windows = parseRateWindows({ 'x-ratelimit-limit-requests': '100', 'x-ratelimit-remaining-requests': '9', 'x-ratelimit-reset-requests': '1m6s', 'x-ratelimit-limit-tokens': '1000', 'x-ratelimit-remaining-tokens': '100', 'x-ratelimit-reset-tokens': '2m' }, at);
  expect(windows).toMatchObject([{ kind: 'requests', limit: 100, remaining: 9, resetAt: '2026-11-05T08:01:06.000Z' }, { kind: 'tokens', limit: 1000, remaining: 100 }]);
  expect(rateLimited(windows, at + 1000)).toBe(true); expect(rateLimited(windows, at + 66_000)).toBe(false);
  expect(rateLimited(windows.map(window => ({ ...window, remaining: window.limit / 10 })), at)).toBe(false);
});
it('reads Anthropic RFC3339 input/output limits without retaining unrelated headers', () => {
  const windows = parseRateWindows({ 'Anthropic-RateLimit-Input-Tokens-Limit': '1000', 'Anthropic-RateLimit-Input-Tokens-Remaining': '0', 'Anthropic-RateLimit-Input-Tokens-Reset': '2026-11-05T08:02:00Z', authorization: 'secret-canary', 'x-request-id': 'private-id' }, at);
  expect(windows).toMatchObject([{ kind: 'input-tokens', remaining: 0, limit: 1000 }]);
  expect(rateLimited(windows, at)).toBe(true); expect(JSON.stringify(windows)).not.toContain('secret-canary'); expect(JSON.stringify(windows)).not.toContain('private-id');
});
it('treats missing, malformed, expired and inconsistent headroom as unknown', () => {
  for (const [limit, remaining, reset] of [['0','0','1m'],['100','-1','1m'],['100','101','1m'],['100','9','unknown'],['100','9','-1s'],['NaN','9','1m']]) expect(parseRateWindows({ 'x-ratelimit-limit-requests': limit!, 'x-ratelimit-remaining-requests': remaining!, 'x-ratelimit-reset-requests': reset! }, at)).toEqual([]);
  expect(parseRateWindows({}, at)).toEqual([]);
  const windows = parseRateWindows({ 'anthropic-ratelimit-requests-limit': '100', 'anthropic-ratelimit-requests-remaining': '0', 'anthropic-ratelimit-requests-reset': '2026-11-06T08:00:00Z' }, at);
  expect(rateLimited(windows, at + 300_001)).toBe(false);
});
it('keeps DeepSeek currencies separate and uses the reported amounts instead of estimating a balance', () => {
  expect(parseProviderBalance('deepseek', { is_available: true, balance_infos: [{ currency: 'CNY', total_balance: '110.00', granted_balance: '10.00', topped_up_balance: '100.00' }, { currency: 'USD', total_balance: '9.75', granted_balance: '0', topped_up_balance: '9.75' }] })).toEqual({ available: true, balances: [{ currency: 'CNY', available: 110, granted: 10, purchased: 100 }, { currency: 'USD', available: 9.75, granted: 0, purchased: 9.75 }] });
});
it('reads OpenRouter account credits and Moonshot reported USD balances without fabricating usage', () => {
  expect(parseProviderBalance('openrouter', { data: { total_credits: 100.5, total_usage: 25.75 } })).toMatchObject({ balances: [{ currency: 'USD', available: 74.75, purchased: 100.5, used: 25.75 }] });
  expect(parseProviderBalance('moonshot', { code: 0, status: true, scode: '0x0', data: { available_balance: 10, voucher_balance: 10, cash_balance: -1 } })).toMatchObject({ balances: [{ currency: 'USD', available: 10, granted: 10, purchased: -1 }] });
});
it.each([{ data: {} }, { error: { message: 'secret-canary' } }, { is_available: true, balance_infos: [{ currency: 'USD', total_balance: 'NaN' }] }])('rejects malformed balance data rather than displaying zero', body => { expect(() => parseProviderBalance('deepseek', body)).toThrow(); });
