import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Engine, estimateTokens } from '@mermaide/engine';
import { createSessionStore, createTurnStore, migrate, openDatabase } from '@mermaide/storage';
import { afterEach, expect, it } from 'vitest';
import { ScriptedModel, stop, text } from '../../engine/test/support/scripted.ts';
import { SpecEngine } from '../src/engine.ts';
import { TaskRunner } from '../src/runner.ts';

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0)) await cleanup(); });
function fixture(review: 'approved' | 'rejected' | 'pending' | 'none', passed = true) {
  const workspace = realpathSync(mkdtempSync(join(tmpdir(), 'mermaide-external-task-'))), directory = join(workspace, '.mermaide/specs/demo'); mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, 'requirements.md'), '# Requirements\n'); writeFileSync(join(directory, 'design.md'), '# Design\n');
  writeFileSync(join(directory, 'tasks.md'), '- [ ] 1. Write the external fixture\n');
  writeFileSync(join(directory, 'spec.json'), JSON.stringify({ version: 1, workflow: 'requirements-first', phase: 'executing', approvals: { requirements: null, design: null, tasks: null } }));
  const db = openDatabase(':memory:'); migrate(db);
  const model = new ScriptedModel([[text('Agent finished'), stop]]), host = new Engine({ sessions: createSessionStore(db), turns: createTurnStore(db), model, tools: [] });
  const specs = new SpecEngine({ workspace, host }); let verified = 0;
  const runner = new TaskRunner({ workspace, host: { createSession: input => host.createSession(input), getSession: id => host.getSession(id), turns: host.turns, whenEnded: (id, signal) => host.whenEnded(id, signal), abort: id => host.abort(id), editedFiles: () => review === 'none' ? [] : ['value.txt'] }, specs, estimate: estimateTokens, readAccess: () => ({ allowed: true }), reviewDecision: () => review,
    verifier: { verify: async () => { verified++; return passed ? { outcome: 'passed', checks: [] } : { outcome: 'failed', summary: 'Fixture checks failed', checks: [] }; } },
  });
  cleanups.push(async () => { runner.close(); await runner.idle(); specs.close(); await host.close(); db.close(); rmSync(workspace, { recursive: true, force: true }); });
  return { runner, model, host, verified: () => verified, tasks: () => readFileSync(join(directory, 'tasks.md'), 'utf8') };
}

it('dispatches the original task context in a supervised session and keeps verification and external attribution', async () => {
  const h = fixture('approved'); const result = await h.runner.runTask({ id: 'demo', task: '1' }, { model: 'external/local', maxAttempts: 1 });
  if (!result.ok) throw new Error(result.error.message);
  const receipt = result.value.runs[0]!.receipt;
  expect(receipt).toMatchObject({ executor: 'external:local', model: 'external/local', outcome: 'passed', verification: 'passed' });
  expect(h.host.getSession(receipt.sessionId!)).toMatchObject({ ok: true, value: { mode: 'supervised', agent: 'spec-task-exec', model: 'external/local' } });
  expect(JSON.stringify(h.model.requests[0])).toContain('Write the external fixture');
  expect(h.verified()).toBe(1); expect(h.tasks()).toContain('- [x] 1.');
});

it.each(['rejected', 'pending'] as const)('keeps the task unchecked when external changes are %s', async review => {
  const h = fixture(review); const result = await h.runner.runTask({ id: 'demo', task: '1' }, { model: 'external/local', maxAttempts: 1 });
  if (!result.ok) throw new Error(result.error.message);
  expect(result.value.runs[0]!.receipt).toMatchObject({ executor: 'external:local', outcome: 'blocked' });
  expect(h.tasks()).toContain('- [ ] 1.'); expect(h.verified()).toBe(0);
});

it('does not complete an external task just because the agent finished when verification fails', async () => {
  const h = fixture('none', false); const result = await h.runner.runTask({ id: 'demo', task: '1' }, { model: 'external/local', maxAttempts: 1 });
  if (!result.ok) throw new Error(result.error.message);
  expect(result.value.runs[0]!.receipt).toMatchObject({ executor: 'external:local', outcome: 'failed', verification: 'failed' });
  expect(h.verified()).toBe(1); expect(h.tasks()).toContain('- [ ] 1.');
});
