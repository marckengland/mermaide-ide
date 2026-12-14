import { afterEach, expect, it } from 'vitest';
import { Session, Turn, RoutingReport, UsageExport } from '@mermaide/protocol';
import { startCore, type Cleanup } from './support/live-core.ts';
const cleanups: Cleanup[] = [];
afterEach(async () => { for (const release of cleanups.splice(0).reverse()) await release(); });
const models = (api: string) => `version: 1\nproviders:\n  fake: { name: Fake, sdk: openai-compatible, api: '${api}', env: [FAKE_API_KEY] }\nmodels:\n  fake/strong: { contextWindow: 100000, maxOutput: 1024, price: { input: 5, output: 5 } }\n  fake/cheap: { contextWindow: 100000, maxOutput: 1024, price: { input: 1, output: 1 } }\nroles:\n  default: [fake/strong, fake/cheap]\n  review: [fake/strong]\nrouting: { auto: true, reviewSampleRate: 1 }\n`;
it('runs the cheaper configured model, measures one real diff through Core, and stops sampling when disabled', async () => {
  const write = (path: string) => ({ pieces: [], pauseMs: 0, toolCalls: [{ id: 'write-fixture-' + path, name: 'write', args: { path, content: '42\n' } }] });
  const core = await startCore(cleanups, { models, replies: [write('src/one.txt'), { pieces: ['Done'], pauseMs: 0 }, { pieces: ['{"agree":true}'], pauseMs: 0 }, write('src/two.txt'), { pieces: ['Done'], pauseMs: 0 }], files: { '.mermaide/permissions.yaml': "version: 1\nrules:\n  - { kind: write, pattern: 'src/**', decision: allow }\n" } });
  const before = await core.bridge.call('getRouting', {}); if (!before.ok) throw new Error(before.error.message);
  expect(RoutingReport.parse(before.value).rows).toEqual([]); expect(core.bodies).toHaveLength(0);
  const run = async (name: string) => {
    const created = await core.bridge.call('createSession', { body: { title: name, mode: 'autopilot' } }); if (!created.ok) throw new Error(created.error.message);
    const session = Session.parse(created.value);
    const submitted = await core.bridge.call('createTurn', { params: { id: session.id }, body: { prompt: 'Write 42 to src/' + name + '.txt' } }); if (!submitted.ok) throw new Error(submitted.error.message);
    const turn = Turn.parse(submitted.value);
    await expect.poll(async () => { const result = await core.bridge.call('getTurn', { params: { id: turn.id } }); return result.ok ? (result.value as { state: string }).state : result.error.message; }).toBe('completed');
    return turn;
  };
  const turn = await run('one');
  await expect.poll(async () => { const result = await core.bridge.call('getRouting', {}); return result.ok ? RoutingReport.parse(result.value).rows[0]?.samples : -1; }).toBe(1);
  expect(core.bodies).toHaveLength(3);
  expect(core.bodies[0]).toMatchObject({ model: 'cheap' }); expect(core.bodies[2]).toMatchObject({ model: 'strong' });
  expect(JSON.stringify(core.bodies[2])).toContain('42');
  const usage = await core.bridge.call('exportUsage', { query: {} }); if (!usage.ok) throw new Error(usage.error.message);
  expect(UsageExport.parse(usage.value).csv).toContain('routing-review:' + turn.id);
  const current = await core.bridge.call('getRouting', {}); if (!current.ok) throw new Error(current.error.message);
  const report = RoutingReport.parse(current.value);
  expect(report.rows[0]).toMatchObject({ model: 'fake/cheap', taskClass: 'default:vibe:M', attempts: 1, samples: 1, agreements: 1, trusted: false, verified: 0 });
  const saved = await core.bridge.call('putRouting', { body: { revision: report.revision, settings: { ...report.user, auto: false } } }); if (!saved.ok) throw new Error(saved.error.message);
  await run('two');
  expect(core.bodies).toHaveLength(5); expect(core.bodies[3]).toMatchObject({ model: 'strong' });
  const final = await core.bridge.call('getRouting', {}); if (!final.ok) throw new Error(final.error.message);
  expect(RoutingReport.parse(final.value).rows.reduce((sum, row) => sum + row.samples, 0)).toBe(1);
}, 30_000);
it('invalidates a streamed sample when an applicable budget changes after admission', async () => {
  const { dirname, join } = await import('node:path');
  const { openDatabase, createRoutingScorecardStore } = await import('@mermaide/storage');
  const { workspaceDbPath, workspaceHash } = await import('../../../../core/packages/cli/src/runfile.ts');
  const core = await startCore(cleanups, { models, replies: [{ pieces: [], toolCalls: [{ id: 'budget-write', name: 'write', args: { path: 'src/budget.txt', content: '42\n' } }], pauseMs: 0 }, { pieces: ['Done'], pauseMs: 0 }, { pieces: ['{"agree":', 'true}'], pauseMs: 1000 }], files: { '.mermaide/permissions.yaml': "version: 1\nrules:\n  - { kind: write, pattern: 'src/**', decision: allow }\n" } });
  const created = await core.bridge.call('createSession', { body: { title: 'Budget identity', mode: 'autopilot' } }); if (!created.ok) throw new Error(created.error.message);
  const submitted = await core.bridge.call('createTurn', { params: { id: Session.parse(created.value).id }, body: { prompt: 'Write 42 to src/budget.txt' } }); if (!submitted.ok) throw new Error(submitted.error.message);
  const turn = Turn.parse(submitted.value);
  await expect.poll(() => core.bodies.length, { timeout: 10_000 }).toBe(3);
  const budget = await core.bridge.call('putBudget', { body: { scope: 'day', timezone: 'UTC', limitUsd: 10 } }); if (!budget.ok) throw new Error(budget.error.message);
  const db = openDatabase(workspaceDbPath(join(dirname(core.workspace), 'data'), workspaceHash(core.workspace)));
  try {
    const store = createRoutingScorecardStore(db);
    await expect.poll(() => store.forTurn(turn.id)[0]?.review, { timeout: 10_000 }).toBe('failed');
    expect(store.counts()[0]).toMatchObject({ samples: 0, agreements: 0 });
  } finally { db.close(); }
}, 30_000);
