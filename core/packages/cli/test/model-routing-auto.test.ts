import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, expect, it } from 'vitest';
import { CatalogService } from '@mermaide/catalog';
import { Egress } from '@mermaide/egress';
import { ok, SessionId, TurnId } from '@mermaide/protocol';
import type { ModelRequest } from '@mermaide/engine';
import { createRoutingScorecardStore, createRoutingStore, createTurnStore, migrate, openDatabase } from '@mermaide/storage';
import { RuntimeRouting } from '../src/model-routing.ts';

const close: (() => void | Promise<void>)[] = [];
afterEach(async () => { for (const release of close.splice(0).reverse()) await release(); });
const sessionId = SessionId.parse('ses_00000000000000000000000004'), turnId = TurnId.parse('trn_00000000000000000000000004');
function fixture(cliff = false, clock?: () => number) {
  const root = mkdtempSync(join(tmpdir(), 'mermaide-runtime-auto-')); close.push(() => rmSync(root, { recursive: true, force: true }));
  const network = new Egress({ auditLog: join(root, 'audit.jsonl') }); close.push(() => network.close());
  const userPath = join(root, 'models.yaml');
  writeFileSync(userPath, `version: 1\nproviders:\n  test: { name: Test, api: 'http://127.0.0.1:9/v1', sdk: openai-compatible }\nmodels:\n  test/first: { contextWindow: 100000, maxOutput: 1000, price: { input: 10, output: 0, cacheRead: 1 }${cliff ? ", cliffs: [{ aboveInputTokens: 1000, scope: request, inputMultiplier: 2 }]" : ''} }\n  test/second: { contextWindow: 100000, maxOutput: 1000, price: { input: 5, output: 0 } }\nroles:\n  default: [test/first, test/second]\nrouting: { auto: true }\n`);
  const catalog = new CatalogService({ bundledPath: undefined, userPath, feed: { url: 'https://catalog.invalid', cacheDir: root, trustedKeys: [] }, egress: network });
  const db = openDatabase(':memory:'); close.push(() => { db.close(); }); migrate(db);
  const at = '2026-11-05T00:00:00.000Z';
  db.prepare("INSERT INTO sessions(id,title,type,mode,status,created_at,updated_at) VALUES (?, 'Task', 'vibe', 'autopilot', 'idle', ?, ?)").run(sessionId, at, at);
  db.prepare("INSERT INTO turns(id,session_id,ordinal,state,prompt,request_fingerprint,created_at,updated_at) VALUES (?, ?, 1, 'calling_model', 'Task', 'one', ?, ?)").run(turnId, sessionId, at, at);
  const calls: string[] = [], turns = createTurnStore(db), scorecard = createRoutingScorecardStore(db);
  const routing = new RuntimeRouting({ catalog, network, turns, store: createRoutingStore(db), scorecard, engine: () => undefined, defaultChain: () => ['test/first', 'test/second'], agentRole: () => null, factory: { client: async id => ok({ async *stream() { calls.push(id); yield { type: 'text-delta' as const, text: 'Done' }; yield { type: 'finish' as const, reason: 'stop' as const }; } }) }, clock: clock ?? (() => Date.parse(at)) });
  const turn = { id: turnId, sessionId, step: 1, agent: 'build', model: null };
  const request: ModelRequest = { sessionId, turnId, step: 1, system: 'x'.repeat(8192), messages: [{ role: 'user', content: [{ type: 'text', text: 'Task' }] }], tools: [] };
  return { root, db, catalog, routing, calls, scorecard, turn, request };
}

it('selects by the admitted candidate request before any provider call and records its task class', async () => {
  const h = fixture(), signal = new AbortController().signal;
  const selected = await h.routing.select({ turn: h.turn, messages: h.request.messages, prepare: model => ({ ...h.request, model }) }, signal);
  expect(selected).toBe('test/second'); expect(h.calls).toEqual([]);
  expect(h.routing.decisions(turnId).at(-1)).toMatchObject({ model: 'test/second', reason: 'cheapest-expected', taskClass: 'default:vibe:M' });
  for await (const _event of h.routing.stream({ ...h.request, model: selected }, signal)) {}
  expect(h.calls).toEqual(['test/second']);
  expect(h.scorecard.counts('default:vibe:M')[0]).toMatchObject({ model: 'test/second', attempts: 1, verified: 0 });
});

it('keeps a matching observed warm prefix at the next ordinary turn boundary', async () => {
  const h = fixture(), signal = new AbortController().signal;
  await h.routing.select({ turn: { ...h.turn, model: 'test/first' }, messages: h.request.messages, prepare: model => ({ ...h.request, model }) }, signal);
  const stream = h.routing.stream({ ...h.request, model: 'test/first' }, signal)[Symbol.asyncIterator]();
  await stream.next();
  h.routing.noteUsage({ sessionId, turnId, step: 1, model: 'test/first', cacheRead: 2000, cacheWrite: 0, cacheWrite1h: 0, at: '2026-11-05T00:00:00.000Z' });
  while (!(await stream.next()).done) {}
  const next = TurnId.parse('trn_00000000000000000000000005'), at = '2026-11-05T00:00:00.000Z';
  h.db.prepare("INSERT INTO turns(id,session_id,ordinal,state,prompt,request_fingerprint,created_at,updated_at) VALUES (?, ?, 2, 'calling_model', 'Next', 'two', ?, ?)").run(next, sessionId, at, at);
  const selected = await h.routing.select({ turn: { ...h.turn, id: next }, messages: h.request.messages, prepare: model => ({ ...h.request, turnId: next, model }) }, signal);
  expect(selected).toBe('test/first'); expect(h.routing.decisions(next).at(-1)?.reason).toBe('cache-keep');
});

it('refuses an uncompacted pinned request above its price cliff before dispatch', async () => {
  const h = fixture(true), signal = new AbortController().signal;
  await h.routing.select({ turn: { ...h.turn, model: 'test/first' }, messages: h.request.messages, prepare: model => ({ ...h.request, model }) }, signal);
  await expect(h.routing.preflight({ ...h.request, model: 'test/first' }, signal)).rejects.toThrow(/cliff|compact/i);
  expect(h.calls).toEqual([]);
});

it('attributes verifier and user rejection feedback once to the model that actually ran', async () => {
  const h = fixture(), signal = new AbortController().signal;
  const model = await h.routing.select({ turn: h.turn, messages: h.request.messages }, signal);
  for await (const _event of h.routing.stream({ ...h.request, model }, signal)) {}
  h.routing.verified({ sessionId, turnId, passed: true });
  h.routing.verified({ sessionId, turnId, passed: true });
  expect(h.scorecard.counts()[0]).toMatchObject({ model: 'test/second', attempts: 1, verified: 1, passes: 1 });
  h.routing.review({ sessionId, turnId, decision: 'rejected' });
  h.routing.review({ sessionId, turnId, decision: 'rejected' });
  expect(h.scorecard.counts()[0]).toMatchObject({ attempts: 1, verified: 1, passes: 0, overrides: 1 });
});

it('applies the final context guard to provider fallback destinations before they dispatch', async () => {
  const h = fixture(), signal = new AbortController().signal;
  writeFileSync(join(h.root, 'models.yaml'), "version: 1\nproviders:\n  test: { name: Test, api: 'http://127.0.0.1:9/v1', sdk: openai-compatible }\nmodels:\n  test/first: { contextWindow: 100000, maxOutput: 1000, price: { input: 1, output: 0 } }\n  test/second: { contextWindow: 100, maxOutput: 10, price: { input: 10, output: 0 } }\nroles:\n  default: [test/first, test/second]\nrouting: { auto: true }\n");
  expect(h.catalog.reloadUser().ok).toBe(true);
  const dispatched: string[] = [];
  const routing = new RuntimeRouting({ catalog: h.catalog, network: new Egress({ auditLog: join(h.root, 'fallback-audit.jsonl') }), turns: createTurnStore(h.db), store: createRoutingStore(h.db), engine: () => undefined, defaultChain: () => ['test/first', 'test/second'], agentRole: () => null, factory: { client: async id => ok({ async *stream() { dispatched.push(id); if (id === 'test/first') yield { type: 'error' as const, error: { class: 'rate_limit' as const, retryable: true, message: 'Next' } }; else { yield { type: 'text-delta' as const, text: 'unsafe fallback' }; yield { type: 'finish' as const, reason: 'stop' as const }; } } }) } });
  const model = await routing.select({ turn: h.turn, messages: h.request.messages, prepare: model => ({ ...h.request, model }) }, signal);
  const run = async () => { for await (const _event of routing.stream({ ...h.request, model }, signal)) {} };
  await expect(run()).rejects.toThrow(/context window/i);
  expect(dispatched).toEqual(['test/first']);
});
it('observes an opt-out saved by another Core before choosing a model', async () => {
  const h = fixture();
  const other = new CatalogService({ bundledPath: undefined, userPath: join(h.root, 'models.yaml'), feed: { url: 'https://catalog.invalid', cacheDir: h.root, trustedKeys: [] }, egress: {} as Egress });
  const inspected = other.routingConfig();
  expect(other.setRouting({ ...inspected.user, auto: false }, inspected.revision)).toEqual({ ok: true });
  const selected = await h.routing.select({ turn: h.turn, messages: h.request.messages }, new AbortController().signal);
  expect(selected).toBe('test/first'); expect(h.calls).toEqual([]);
});
it('does not start a fresh cache TTL when a slow response finishes', async () => {
  let now = Date.parse('2026-11-05T00:00:00.000Z');
  const h = fixture(false, () => now), signal = new AbortController().signal;
  await h.routing.select({ turn: { ...h.turn, model: 'test/first' }, messages: h.request.messages, prepare: model => ({ ...h.request, model }) }, signal);
  const stream = h.routing.stream({ ...h.request, model: 'test/first' }, signal)[Symbol.asyncIterator](); await stream.next();
  now = Date.parse('2026-11-05T00:10:00.000Z');
  h.routing.noteUsage({ sessionId, turnId, step: 1, model: 'test/first', cacheRead: 2000, cacheWrite: 0, cacheWrite1h: 0, at: '2026-11-05T00:10:00.000Z' });
  while (!(await stream.next()).done) {}
  const next = TurnId.parse('trn_00000000000000000000000006'), at = '2026-11-05T00:10:00.000Z';
  h.db.prepare("INSERT INTO turns(id,session_id,ordinal,state,prompt,request_fingerprint,created_at,updated_at) VALUES (?, ?, 2, 'calling_model', 'Next', 'slow-two', ?, ?)").run(next, sessionId, at, at);
  const routing = h.routing;
  // A ten-minute response cannot renew the input prefix's five-minute cache lifetime.
  const selected = await routing.select({ turn: { ...h.turn, id: next }, messages: h.request.messages, prepare: model => ({ ...h.request, turnId: next, model }) }, signal);
  expect(selected).toBe('test/second');
});
it('does not transfer an observed warm cache to a changed provider endpoint with the same model ID', async () => {
  const { readFileSync } = await import('node:fs');
  const h = fixture(), signal = new AbortController().signal;
  await h.routing.select({ turn: { ...h.turn, model: 'test/first' }, messages: h.request.messages, prepare: model => ({ ...h.request, model }) }, signal);
  const stream = h.routing.stream({ ...h.request, model: 'test/first' }, signal)[Symbol.asyncIterator](); await stream.next();
  h.routing.noteUsage({ sessionId, turnId, step: 1, model: 'test/first', cacheRead: 2000, cacheWrite: 0, cacheWrite1h: 0, at: '2026-11-05T00:00:00.000Z' });
  while (!(await stream.next()).done) {}
  const path = join(h.root, 'models.yaml'); writeFileSync(path, readFileSync(path, 'utf8').replace('127.0.0.1:9/v1', '127.0.0.1:10/v1'));
  const next = TurnId.parse('trn_00000000000000000000000007'), at = '2026-11-05T00:00:00.000Z';
  h.db.prepare("INSERT INTO turns(id,session_id,ordinal,state,prompt,request_fingerprint,created_at,updated_at) VALUES (?, ?, 2, 'calling_model', 'Next', 'endpoint-two', ?, ?)").run(next, sessionId, at, at);
  expect(await h.routing.select({ turn: { ...h.turn, id: next }, messages: h.request.messages, prepare: model => ({ ...h.request, turnId: next, model }) }, signal)).toBe('test/second');
});
