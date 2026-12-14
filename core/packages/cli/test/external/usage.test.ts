import { expect, it } from 'vitest';
import { ExternalUsage } from '../../src/external/usage.ts';

it('records cumulative agent reports as deltas without double-counting continuations', () => {
  const usage = new ExternalUsage();
  usage.update({ sessionUpdate: 'usage_update', used: 500, size: 8000, cost: { amount: 0.2, currency: 'USD' } });
  const first = usage.finish({ totalTokens: 130, inputTokens: 100, outputTokens: 30, thoughtTokens: 10, cachedReadTokens: 20, cachedWriteTokens: 0 });
  expect(first.tokens).toMatchObject({ input: 80, output: 30, reasoning: 10, cacheRead: 20, cacheWrite: 0 });
  expect(first.providerCostUsd).toBe(0.2); expect(first.reported).toBe(true);
  usage.update({ sessionUpdate: 'usage_update', used: 600, size: 8000, cost: { amount: 0.35, currency: 'USD' } });
  const next = usage.finish({ totalTokens: 185, inputTokens: 140, outputTokens: 45, thoughtTokens: 12, cachedReadTokens: 30, cachedWriteTokens: 0 });
  expect(next.tokens).toMatchObject({ input: 30, output: 15, reasoning: 2, cacheRead: 10, cacheWrite: 0 });
  expect(next.providerCostUsd).toBeCloseTo(0.15);
  expect(usage.finish(undefined)).toMatchObject({ reported: false, providerCostUsd: null, tokens: { input: null, output: null } });
});

it('keeps unreported cache splits, reset counters and non-USD costs unknown', () => {
  const usage = new ExternalUsage();
  expect(usage.finish({ totalTokens: 11, inputTokens: 10, outputTokens: 1 }).tokens).toMatchObject({ input: null, output: 1, cacheRead: null, cacheWrite: null });
  usage.update({ sessionUpdate: 'usage_update', used: 10, size: 100, cost: { amount: 4, currency: 'EUR' } });
  expect(usage.finish(undefined).providerCostUsd).toBeNull();
  const reset = usage.finish({ totalTokens: 6, inputTokens: 5, outputTokens: 1, cachedReadTokens: 0, cachedWriteTokens: 0 });
  expect(reset.tokens.input).toBeNull(); expect(reset.tokens.output).toBe(0);
});

it('never persists arbitrary metadata, negative counters, NaN or fake missing-cost zeroes', () => {
  const usage = new ExternalUsage();
  usage.update({ sessionUpdate: 'usage_update', used: 3, size: 100, cost: { amount: -1, currency: 'USD', _meta: { secret: 'PRIVATE_USAGE_CANARY' } } });
  const report = usage.finish({ totalTokens: NaN, inputTokens: -2, outputTokens: 4, _meta: { secret: 'PRIVATE_USAGE_CANARY' } });
  expect(report.providerCostUsd).toBeNull(); expect(report.tokens.input).toBeNull(); expect(report.tokens.output).toBeNull();
  expect(JSON.stringify(report)).not.toContain('PRIVATE_USAGE_CANARY');
});
