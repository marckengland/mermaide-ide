import { expect, it } from "vitest";
import { SessionId, TurnId } from "@mermaide/protocol";
import { Router } from "../src/router.ts";
const input = { key: 'headroom', sessionId: SessionId.parse('ses_00000000000000000000000001'), turnId: TurnId.parse('trn_00000000000000000000000001'), step: 1, roles: { default: ['test/a', 'test/b', 'test/c'] } };
const create = (low: (model: string) => boolean) => new Router({ available: async () => true, rateLimited: low, autoEstimate: model => ({ cost: model === 'test/b' ? 0.001 : 0.01, coldCost: model === 'test/b' ? 0.001 : 0.01, success: 1, cliff: false }) });
it('puts low reported headroom last in role-first selection and fallback order', async () => {
  const router = create(model => model === 'test/a');
  expect(await router.select(input)).toMatchObject({ model: 'test/b', reason: 'rate-limit-avoid' });
  const healthyFirst = create(model => model === 'test/b'); await healthyFirst.select(input);
  expect(healthyFirst.fallbackChain(input.key)).toEqual(['test/a','test/c','test/b']);
});
it('prefers capacity over a cheaper auto estimate at a permitted boundary', async () => {
  const router = create(model => model === 'test/b');
  expect((await router.select({ ...input, inputTokens: 1000, expectedOutputTokens: 100, auto: { enabled: true, taskClass: 'default:vibe:M', cacheAware: true } })).model).toBe('test/a');
});
it('preserves explicit pins and active edits even when their observed window is low', async () => {
  const pinned = create(model => model === 'test/a'); expect((await pinned.select({ ...input, pinnedModel: 'test/a' })).model).toBe('test/a');
  let low = false; const active = create(model => low && model === 'test/a'); await active.select(input); active.emitted(input.key); low = true;
  expect((await active.select({ ...input, step: 2 })).model).toBe('test/a');
});
it('still selects a usable role model when every known window is low', async () => { expect((await create(() => true).select(input)).model).toBe('test/a'); });
it('does not undo pending escalation and chooses a stronger usable model with headroom', async () => {
  const router = create(model => model === 'test/b'); await router.select(input);
  router.verification(input.key, { id: 'one', passed: false }); router.verification(input.key, { id: 'two', passed: false }); router.checkpoint(input.key, { id: 'accepted', kind: 'accepted' });
  expect(await router.select({ ...input, step: 2 })).toMatchObject({ model: 'test/c', reason: 'escalation:verification' });
});
