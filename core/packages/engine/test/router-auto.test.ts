import { expect, it } from 'vitest';
import { SessionId, TurnId } from '@mermaide/protocol';
import { Router } from '../src/router.ts';

const sessionId = SessionId.parse('ses_00000000000000000000000002'), turnId = TurnId.parse('trn_00000000000000000000000002');
const input = { key: 'auto-task', sessionId, turnId, step: 1, roles: { default: ['test/first', 'test/second'], escalation: ['test/strong'] }, inputTokens: 1000, expectedOutputTokens: 100, auto: { enabled: true, taskClass: 'backend:task:S', cacheAware: true } };
const costs: Record<string, { cost: number | null; coldCost: number | null; success: number; cliff: boolean }> = {
  'test/first': { cost: 0.02, coldCost: 0.02, success: 1, cliff: false },
  'test/second': { cost: 0.01, coldCost: 0.01, success: 1, cliff: false },
  'test/strong': { cost: 0.03, coldCost: 0.03, success: 1, cliff: false },
};
const create = (overrides: Partial<typeof costs> = {}, candidates: readonly string[] = []) => new Router({ available: async () => true, autoCandidates: () => candidates, autoEstimate: model => ({ ...costs[model]!, ...overrides[model] }) });

it('keeps role-first behavior when auto routing is off', async () => {
  const router = create();
  expect((await router.select({ ...input, auto: { ...input.auto, enabled: false } })).model).toBe('test/first');
});

it('chooses expected cost per verified success rather than the lowest sticker price', async () => {
  const router = create({ 'test/second': { cost: 0.01, coldCost: 0.01, success: 0.25, cliff: false } });
  expect((await router.select(input)).model).toBe('test/first');
  const good = create();
  expect(await good.select(input)).toMatchObject({ model: 'test/second', reason: 'cheapest-expected', estimatedCost: 0.01, taskClass: 'backend:task:S' });
});

it('adds only trusted per-class candidates and never borrows the escalation role for cost savings', async () => {
  const router = create({ 'test/cheap': { cost: 0.001, coldCost: 0.001, success: 1, cliff: false }, 'test/strong': { cost: 0, coldCost: 0, success: 1, cliff: false } }, ['test/cheap']);
  expect((await router.select(input)).model).toBe('test/cheap');
  expect((await create({ 'test/strong': { cost: 0, coldCost: 0, success: 1, cliff: false } }).select(input)).model).toBe('test/second');
});

it('retains an unknown-price current model instead of claiming provable savings', async () => {
  const router = create({ 'test/first': { cost: null, coldCost: null, success: 1, cliff: false } });
  expect((await router.select(input)).model).toBe('test/first');
});

it('never switches an explicit pin or an active edit for a cheaper estimate', async () => {
  const pinned = create();
  expect((await pinned.select({ ...input, pinnedModel: 'test/first' })).model).toBe('test/first');
  const router = create(); await router.select({ ...input, auto: { ...input.auto, enabled: false } }); router.emitted(input.key);
  expect((await router.select({ ...input, step: 2 })).model).toBe('test/first');
});

it('preserves a warm cache unless a new model is cheaper after its cold-prefix cost', async () => {
  const router = create({ 'test/first': { cost: 0.002, coldCost: 0.02, success: 1, cliff: false } });
  await router.select({ ...input, auto: { ...input.auto, enabled: false } }); router.emitted(input.key);
  router.checkpoint(input.key, { id: 'accepted', kind: 'accepted' });
  expect(await router.select({ ...input, step: 2 })).toMatchObject({ model: 'test/first', reason: 'cache-keep', estimatedCost: 0.002 });
  const cheaper = create({ 'test/first': { cost: 0.002, coldCost: 0.02, success: 1, cliff: false }, 'test/second': { cost: 0.001, coldCost: 0.001, success: 1, cliff: false } });
  await cheaper.select({ ...input, auto: { ...input.auto, enabled: false } }); cheaper.emitted(input.key); cheaper.checkpoint(input.key, { id: 'accepted', kind: 'accepted' });
  expect((await cheaper.select({ ...input, step: 2 })).model).toBe('test/second');
});

it('avoids a price cliff using a usable candidate without one', async () => {
  const router = create({ 'test/first': { cost: 0.001, coldCost: 0.001, success: 1, cliff: true } });
  expect(await router.select(input)).toMatchObject({ model: 'test/second', reason: 'cliff-avoid' });
});

it('does not undo a required escalation with a cheaper cost pick', async () => {
  const router = create(); await router.select({ ...input, auto: { ...input.auto, enabled: false } }); router.emitted(input.key);
  router.verification(input.key, { id: 'fail-one', passed: false }); router.verification(input.key, { id: 'fail-two', passed: false });
  router.checkpoint(input.key, { id: 'accepted', kind: 'accepted' });
  expect(await router.select({ ...input, step: 2 })).toMatchObject({ model: 'test/second', reason: 'escalation:verification' });
});

it('retains the configured fallback chain after selecting a trusted model outside it', async () => {
  const router = create({ 'test/cheap': { cost: 0.001, coldCost: 0.001, success: 1, cliff: false } }, ['test/cheap']);
  await router.select(input);
  expect(router.fallbackChain(input.key)).toEqual(['test/cheap', 'test/first', 'test/second']);
});

it('removes a cheaper candidate that loses class trust at the next boundary without switching an active edit', async () => {
  let trusted = ['test/cheap'];
  const router = new Router({ available: async () => true, autoCandidates: () => trusted, autoEstimate: model => model === 'test/cheap' ? { cost: 0.001, coldCost: 0.001, success: 1, cliff: false } : costs[model]! });
  expect((await router.select(input)).model).toBe('test/cheap'); router.emitted(input.key); trusted = [];
  expect((await router.select({ ...input, step: 2 })).model).toBe('test/cheap');
  expect((await router.select({ ...input, turnId: TurnId.parse('trn_00000000000000000000000003') })).model).toBe('test/second');
});

it('chooses a fitting candidate rather than an undersized model with a cheaper estimate', async () => {
  const router = new Router({ available: async () => true, autoEstimate: model => ({ ...costs[model]!, contextFits: model !== 'test/first', cost: model === 'test/first' ? 0.001 : costs[model]!.cost }) });
  expect(await router.select(input)).toMatchObject({ model: 'test/second', reason: 'context-avoid' });
});

it('does not promote a costlier out-of-chain candidate merely because its review confidence is high', async () => {
  const router = create({ 'test/extra': { cost: 0.03, coldCost: 0.03, success: 1, cliff: false }, 'test/first': { cost: 0.02, coldCost: 0.02, success: 0.1, cliff: false }, 'test/second': { cost: 0.01, coldCost: 0.01, success: 0.1, cliff: false } }, ['test/extra']);
  expect((await router.select(input)).model).toBe('test/second');
});

it('escalates an out-of-chain trusted model into the configured role before the escalation role', async () => {
  const router = create({ 'test/cheap': { cost: 0.001, coldCost: 0.001, success: 1, cliff: false } }, ['test/cheap']);
  expect((await router.select(input)).model).toBe('test/cheap');
  router.verification(input.key, { id: 'failure-one', passed: false });
  router.verification(input.key, { id: 'failure-two', passed: false });
  router.checkpoint(input.key, { id: 'accepted-cross-role', kind: 'accepted' });
  expect(await router.select({ ...input, step: 2 })).toMatchObject({ model: 'test/first', reason: 'escalation:verification' });
});
