import { afterEach, expect, it } from 'vitest';
import { SessionId, TurnId } from '@mermaide/protocol';
import { openDatabase, migrate } from '../src/index.ts';
import { createRoutingScorecardStore } from '../src/routing-scorecard.ts';

const close: (() => void)[] = [];
afterEach(() => { for (const release of close.splice(0).reverse()) release(); });
const sessionId = SessionId.parse('ses_00000000000000000000000001'), turnId = TurnId.parse('trn_00000000000000000000000001');
const at = '2026-11-05T00:00:00.000Z';
function fixture() {
  const db = openDatabase(':memory:'); close.push(() => db.close()); migrate(db);
  db.prepare("INSERT INTO sessions (id,title,type,mode,status,created_at,updated_at) VALUES (?, 'Task', 'vibe', 'autopilot', 'idle', ?, ?)").run(sessionId, at, at);
  db.prepare("INSERT INTO turns (id,session_id,ordinal,state,prompt,request_fingerprint,created_at,updated_at) VALUES (?, ?, 1, 'completed', 'Fixture', 'one', ?, ?)").run(turnId, sessionId, at, at);
  const store = createRoutingScorecardStore(db);
  const observation = { id: 'source-one', sessionId, turnId, model: 'test/cheap', taskClass: 'backend:task:S', sampled: true, at };
  return { db, store, observation };
}

it('keeps one attempt and one completed agreement after duplicate feedback and store reopening', () => {
  const h = fixture(); h.store.observe(h.observation); h.store.observe(h.observation);
  h.store.verification('source-one', { id: 'verification-one', passed: true });
  h.store.verification('source-one', { id: 'verification-one', passed: true });
  const claim = h.store.claimReview('source-one', { reviewer: 'test/strong', contextHash: 'a'.repeat(64) });
  expect(claim).toBeTruthy();
  expect(h.store.claimReview('source-one', { reviewer: 'test/strong', contextHash: 'a'.repeat(64) })).toBeNull();
  h.store.finishReview('source-one', claim!, 'agreed'); h.store.finishReview('source-one', claim!, 'agreed');
  expect(createRoutingScorecardStore(h.db).counts('backend:task:S')).toEqual([{ model: 'test/cheap', taskClass: 'backend:task:S', attempts: 1, verified: 1, passes: 1, overrides: 0, samples: 1, agreements: 1 }]);
});

it('leaves interrupted and invalid review results out of agreement evidence and never reclaims them', () => {
  const h = fixture(); h.store.observe(h.observation);
  const claim = h.store.claimReview('source-one', { reviewer: 'test/strong', contextHash: 'a'.repeat(64) });
  const reopened = createRoutingScorecardStore(h.db);
  expect(reopened.claimReview('source-one', { reviewer: 'test/strong', contextHash: 'a'.repeat(64) })).toBeNull();
  expect(reopened.counts('backend:task:S')[0]).toMatchObject({ samples: 0, agreements: 0, verified: 0, passes: 0 });
  reopened.finishReview('source-one', claim!, 'failed');
  expect(reopened.counts('backend:task:S')[0]).toMatchObject({ samples: 0, agreements: 0 });
  expect(reopened.claimReview('source-one', { reviewer: 'test/strong', contextHash: 'a'.repeat(64) })).toBeNull();
});

it('refuses owner substitutions, self-review and completion by another claim', () => {
  const h = fixture(); h.store.observe(h.observation);
  expect(() => h.store.observe({ ...h.observation, model: 'test/replacement' })).toThrow(/owner|identity/i);
  expect(() => h.store.claimReview('source-one', { reviewer: 'test/cheap', contextHash: 'a'.repeat(64) })).toThrow(/same|self|review/i);
  const claim = h.store.claimReview('source-one', { reviewer: 'test/strong', contextHash: 'a'.repeat(64) });
  expect(() => h.store.finishReview('source-one', 'wrong-claim', 'agreed')).toThrow(/claim|owner/i);
  h.store.finishReview('source-one', claim!, 'disagreed');
  expect(h.store.counts('backend:task:S')[0]).toMatchObject({ samples: 1, agreements: 0, overrides: 1 });
  expect(h.store.counts('frontend:task:S')).toEqual([]);
});

it('does not create review work for unsampled attempts or count repeated user overrides twice', () => {
  const h = fixture(); h.store.observe({ ...h.observation, sampled: false });
  expect(h.store.claimReview('source-one', { reviewer: 'test/strong', contextHash: 'a'.repeat(64) })).toBeNull();
  h.store.override('source-one'); h.store.override('source-one');
  expect(h.store.counts('backend:task:S')[0]).toMatchObject({ attempts: 1, overrides: 1, samples: 0, verified: 0 });
});
