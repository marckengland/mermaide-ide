import { expect, it } from 'vitest';
import { SessionId, TurnId } from '@mermaide/protocol';
import type { ModelRequest } from '@mermaide/engine';
import { cacheReadEstimate, rememberRoutingCache, routingCostEstimate } from '../src/routing-cost.ts';

const at = new Date('2026-11-05T08:00:00.000Z');
const model = { maxOutput: 1000, contextWindow: 10_000, price: { input: 10, output: 20, cacheRead: 1, cacheWrite5m: 12.5 } };
it('compares warm and cold input using separately priced cache writes rather than free cache guesses', () => {
  const estimate = routingCostEstimate({ model, inputTokens: 1000, expectedOutputTokens: 100, cachedInputTokens: 400, at });
  expect(estimate.cost).toBeCloseTo(0.0099); expect(estimate.coldCost).toBeCloseTo(0.0145);
  expect(estimate).toMatchObject({ cacheReadTokens: 400, expectedOutputTokens: 100, cliff: false, contextFits: true });
});

it('applies the price schedule and whole-request cliff to every applicable rate', () => {
  const scheduled = { ...model, schedule: [{ tz: 'UTC', from: '07:00', to: '09:00', multiplier: 0.5 }] };
  expect(routingCostEstimate({ model: scheduled, inputTokens: 1000, expectedOutputTokens: 100, cachedInputTokens: 400, at }).cost).toBeCloseTo(0.00495);
  const cliff = { ...model, cliffs: [{ aboveInputTokens: 2000, scope: 'request' as const, inputMultiplier: 2, outputMultiplier: 2 }] };
  expect(routingCostEstimate({ model: cliff, inputTokens: 2000, expectedOutputTokens: 100, cachedInputTokens: 0, at })).toMatchObject({ cliff: false });
  const expensive = routingCostEstimate({ model: cliff, inputTokens: 2100, expectedOutputTokens: 100, cachedInputTokens: 0, at });
  expect(expensive.cliff).toBe(true); expect(expensive.cost).toBeCloseTo(0.0565);
});

it('uses each candidate output allowance and refuses to manufacture missing prices', () => {
  expect(routingCostEstimate({ model: { ...model, maxOutput: 50 }, inputTokens: 1000, expectedOutputTokens: 100, cachedInputTokens: 0, at }).cost).toBeCloseTo(0.0135);
  expect(routingCostEstimate({ model: {}, inputTokens: 1000, expectedOutputTokens: 100, cachedInputTokens: 0, at })).toMatchObject({ cost: null, coldCost: null });
  expect(routingCostEstimate({ model: { ...model, price: { ...model.price, reasoning: 30 } }, inputTokens: 1000, expectedOutputTokens: 100, cachedInputTokens: 0, at }).cost).toBeNull();
  expect(routingCostEstimate({ model: { ...model, contextWindow: 1000 }, inputTokens: 1000, expectedOutputTokens: 100, cachedInputTokens: 0, at }).contextFits).toBe(false);
});

const request: ModelRequest = { sessionId: SessionId.parse('ses_00000000000000000000000001'), turnId: TurnId.parse('trn_00000000000000000000000001'), step: 1, model: 'test/one', system: 'Stable workspace guidance '.repeat(100), tools: [], messages: [{ role: 'user', content: [{ type: 'text', text: 'First task' }] }] };
it('reuses only an observed recent prefix for the same model and owning session', () => {
  const cached = rememberRoutingCache(request, { model: 'test/one', cacheRead: 400, cacheWrite: 0, cacheWrite1h: 0 }, at.getTime());
  const next = { ...request, messages: [...request.messages, { role: 'assistant' as const, content: [{ type: 'text' as const, text: 'Done' }] }, { role: 'user' as const, content: [{ type: 'text' as const, text: 'Next task' }] }] };
  expect(cacheReadEstimate(next, 'test/one', cached, at.getTime() + 1000)).toBe(400);
  expect(cacheReadEstimate(next, 'test/two', cached, at.getTime() + 1000)).toBe(0);
  expect(cacheReadEstimate({ ...next, sessionId: SessionId.parse('ses_00000000000000000000000002') }, 'test/one', cached, at.getTime() + 1000)).toBe(0);
  expect(cacheReadEstimate(next, 'test/one', cached, at.getTime() + 300_001)).toBe(0);
  expect(cacheReadEstimate({ ...next, system: 'Changed guidance' }, 'test/one', cached, at.getTime() + 1000)).toBe(0);
});

it('retains no raw prompt and does not infer cache hits from unreported cache usage', () => {
  const cached = rememberRoutingCache(request, { model: 'test/one', cacheRead: null, cacheWrite: null, cacheWrite1h: null }, at.getTime());
  expect(cacheReadEstimate(request, 'test/one', cached, at.getTime() + 1000)).toBe(0);
  expect(JSON.stringify(cached)).not.toContain('Stable workspace guidance');
  const knownHour = rememberRoutingCache(request, { model: 'test/one', cacheRead: 0, cacheWrite: 400, cacheWrite1h: 400 }, at.getTime());
  expect(cacheReadEstimate(request, 'test/one', knownHour, at.getTime() + 600_000)).toBe(400);
});
it('does not extend short-lived or read-only cache tokens when a reply also writes a one-hour block', () => {
  for (const usage of [{ cacheRead: 0, cacheWrite: 1000, cacheWrite1h: 100 }, { cacheRead: 900, cacheWrite: 100, cacheWrite1h: 100 }]) {
    const evidence = rememberRoutingCache(request, { model: 'test/one', ...usage }, at.getTime());
    expect(cacheReadEstimate(request, 'test/one', evidence, at.getTime() + 600_000)).toBe(0);
  }
});
