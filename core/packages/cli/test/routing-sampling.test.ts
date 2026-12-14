import type { ModelEvent } from "@mermaide/engine";
import { afterEach, expect, it } from 'vitest';
import { SessionId, TurnId, ok } from '@mermaide/protocol';
import { createRoutingScorecardStore, openDatabase, migrate } from '@mermaide/storage';
import { ScriptedModel, text, stop, call } from '../../engine/test/support/scripted.ts';
import { RoutingSampler, ROUTING_REVIEW_STEP } from '../src/routing-sampling.ts';
import { usageRole } from '../src/loop-check.ts';
const cleanup: (() => void)[] = [];
afterEach(() => cleanup.splice(0).reverse().forEach(fn => fn()));
function fixture(reply: string | readonly ModelEvent[] = '{"agree":true}') {
  const db = openDatabase(':memory:'); cleanup.push(() => { db.close(); }); migrate(db);
  const sessionId = SessionId.parse('ses_00000000000000000000000001'), turnId = TurnId.parse('trn_00000000000000000000000001'), at = '2026-11-05T00:00:00.000Z';
  db.prepare("INSERT INTO sessions(id,title,type,mode,status,created_at,updated_at) VALUES (?, 'Task', 'vibe', 'autopilot', 'idle', ?, ?)").run(sessionId, at, at);
  db.prepare("INSERT INTO turns(id,session_id,ordinal,state,prompt,request_fingerprint,created_at,updated_at) VALUES (?, ?, 1, 'completed', 'Task', 'one', ?, ?)").run(turnId, sessionId, at, at);
  const store = createRoutingScorecardStore(db), row = store.observe({ id: 'sample-one', sessionId, turnId, model: 'test/cheap', taskClass: 'backend:task:S', sampled: true, at });
  let before = () => {};
  const model = new ScriptedModel([async function* () { before(); yield* typeof reply === 'string' ? [text(reply), stop] : reply; }]), controller = new AbortController();
  let enabled = true, identity = 'config-one', context: { prompt: string; identity: string } | null = { prompt: 'Redacted source diff', identity: 'diff-one' };
  const sampler = new RoutingSampler({ store, factory: { client: async () => ok(model) }, signal: controller.signal, enabled: () => enabled, reviewers: () => ['test/strong'], identity: () => identity, capture: async () => context });
  return { db, store, row, model, sampler, controller, before: (fn: () => void) => { before = fn; }, enable: (value: boolean) => { enabled = value; }, identity: (value: string) => { identity = value; }, context: (value: typeof context) => { context = value; } };
}
it('claims once, measures without tools, and preserves source and review-role attribution', async () => {
  const h = fixture(); await Promise.all([h.sampler.sample(h.row), h.sampler.sample(h.row)]);
  expect(h.model.requests).toHaveLength(1);
  expect(h.model.requests[0]).toMatchObject({ sessionId: h.row.sessionId, turnId: h.row.turnId, step: ROUTING_REVIEW_STEP, model: 'test/strong', tools: [] });
  expect(usageRole(ROUTING_REVIEW_STEP)).toBe('review');
  expect(h.store.counts()[0]).toMatchObject({ samples: 1, agreements: 1, verified: 0 });
  expect(JSON.stringify(h.store.get(h.row.id))).not.toContain('Redacted source diff');
  await h.sampler.sample(h.row); expect(h.model.requests).toHaveLength(1);
});
it('records disagreement as an override without certifying verification', async () => {
  const h = fixture('{"agree":false}'); await h.sampler.sample(h.row);
  expect(h.store.counts()[0]).toMatchObject({ samples: 1, agreements: 0, overrides: 1, verified: 0 });
});
it.each(['yes', '{"agree":true,"command":"accept"}', '```json\n{"agree":true}\n```'])('rejects malformed review output %s without agreement', async reply => {
  const h = fixture(reply); await h.sampler.sample(h.row);
  expect(h.store.get(h.row.id)?.review).toBe('failed'); expect(h.store.counts()[0]?.samples).toBe(0);
});
it('makes no call while disabled, excluded or cancelled', async () => {
  const h = fixture(); h.enable(false); await h.sampler.sample(h.row);
  h.enable(true); h.context(null); await h.sampler.sample(h.row);
  h.context({ prompt: 'source', identity: 'diff' }); h.controller.abort(); await h.sampler.sample(h.row);
  expect(h.model.requests).toEqual([]); expect(h.store.counts()[0]?.samples).toBe(0);
});
it('discards evidence if configuration or source changes during the call', async () => {
  for (const kind of ['config', 'diff', 'disabled']) {
    const h = fixture(); h.before(() => { if (kind === 'config') h.identity('changed'); else if (kind === 'diff') h.context({ prompt: 'other', identity: 'changed' }); else h.enable(false); });
    await h.sampler.sample(h.row); expect(h.store.get(h.row.id)?.review).toBe('failed'); expect(h.store.counts()[0]?.agreements).toBe(0);
  }
});
it('does not count a tool call as agreement', async () => {
  const h = fixture([call('attempt', 'write'), text('{"agree":true}'), stop]);
  await h.sampler.sample(h.row); expect(h.store.counts()[0]?.agreements).toBe(0);
});
it('keeps a budget refusal out of agreements and never retries its claimed sample', async () => {
  const h = fixture(); let admitted = 0;
  const sampler = new RoutingSampler({ store: h.store, signal: h.controller.signal, enabled: () => true, reviewers: () => ['test/strong'], identity: () => 'same', capture: async () => ({ prompt: 'source', identity: 'same' }), factory: { client: async () => ok({ async *stream() { admitted++; throw new Error('Budget denied before network dispatch'); } }) } });
  await sampler.sample(h.row); await sampler.sample(h.row);
  expect(admitted).toBe(1); expect(h.model.requests).toHaveLength(0);
  expect(h.store.get(h.row.id)?.review).toBe('failed'); expect(h.store.counts()[0]?.samples).toBe(0);
});
it('cannot review its own output even if the review role names the source model', async () => {
  const h = fixture(); const sampler = new RoutingSampler({ store: h.store, factory: { client: async () => ok(h.model) }, signal: h.controller.signal, enabled: () => true, reviewers: () => [h.row.model], identity: () => 'same', capture: async () => ({ prompt: 'source', identity: 'same' }) });
  await sampler.sample(h.row); expect(h.model.requests).toHaveLength(0); expect(h.store.counts()[0]?.samples).toBe(0);
});
it('revalidates after delayed budget admission so newly excluded source never reaches dispatch', async () => {
  const h = fixture(); let readable = true, dispatches = 0, validations = 0;
  const sampler = new RoutingSampler({ store: h.store, signal: h.controller.signal, enabled: () => true, reviewers: () => ['test/strong'], identity: () => 'same', capture: async () => readable ? { prompt: 'source', identity: 'same' } : null,
    factory: { client: async () => ok({ async *stream(request, signal) { await sampler.validate(request, signal); validations++; readable = false; await sampler.validate(request, signal); dispatches++; yield text('{"agree":true}'); yield stop; } }) },
  });
  await sampler.sample(h.row); expect(validations).toBe(1); expect(dispatches).toBe(0); expect(h.store.get(h.row.id)?.review).toBe('failed');
});
it('skips review-role entries without credentials before claiming the first usable stronger model', async () => {
  const h = fixture(), opened: string[] = [];
  const sampler = new RoutingSampler({ store: h.store, signal: h.controller.signal, enabled: () => true, reviewers: () => ['test/missing', 'test/strong'], identity: () => 'same', capture: async () => ({ prompt: 'source', identity: 'same' }), factory: { client: async id => { opened.push(id); return id === 'test/missing' ? { ok: false as const, error: { kind: 'unknown_model' as const, message: 'Unavailable fixture' } } : ok(h.model); } } });
  await sampler.sample(h.row);
  expect(opened).toEqual(['test/missing', 'test/strong']); expect(h.model.requests).toHaveLength(1);
  expect(h.store.get(h.row.id)).toMatchObject({ reviewer: 'test/strong', review: 'agreed' });
});
