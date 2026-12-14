import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Engine, estimateTokens } from '@mermaide/engine';
import { createSessionStore, createTurnStore, migrate, openDatabase } from '@mermaide/storage';
import { expect, it } from 'vitest';
import { ScriptedModel, stop, text } from '../../engine/test/support/scripted.ts';
import { SpecEngine } from '../src/engine.ts';
import { TaskRunner } from '../src/runner.ts';

it('verifies a no-edit retry without asking for approval of previously approved changes again', async () => {
  const workspace = realpathSync(mkdtempSync(join(tmpdir(), 'mermaide-external-retry-'))), directory = join(workspace, '.mermaide/specs/demo'); mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, 'requirements.md'), '# Requirements\n'); writeFileSync(join(directory, 'design.md'), '# Design\n');
  writeFileSync(join(directory, 'tasks.md'), '- [ ] 1. Write the external fixture\n');
  writeFileSync(join(directory, 'spec.json'), JSON.stringify({ version: 1, workflow: 'requirements-first', phase: 'executing', approvals: { requirements: null, design: null, tasks: null } }));
  const db = openDatabase(':memory:'); migrate(db);
  const model = new ScriptedModel([[text('Edited'), stop], [text('No further changes'), stop]]), host = new Engine({ sessions: createSessionStore(db), turns: createTurnStore(db), model, tools: [] });
  const specs = new SpecEngine({ workspace, host }); let verified = 0;
  let firstTurn: string | undefined;
  const changed = (id: string) => { firstTurn ??= id; return id === firstTurn ? ['value.txt'] : []; };
  const runner = new TaskRunner({ workspace, host: { createSession: input => host.createSession(input), getSession: id => host.getSession(id), turns: host.turns, whenEnded: (id, signal) => host.whenEnded(id, signal), abort: id => host.abort(id), editedFiles: changed }, specs, estimate: estimateTokens, readAccess: () => ({ allowed: true }), reviewDecision: id => id === firstTurn ? 'approved' : 'none',
    verifier: { verify: async () => ++verified === 1 ? { outcome: 'failed', summary: 'Retry fixture', checks: [] } : { outcome: 'passed', checks: [] } },
  });
  try {
    const result = await runner.runTask({ id: 'demo', task: '1' }, { model: 'external/local', maxAttempts: 2 });
    if (!result.ok) throw new Error(result.error.message);
    expect(result.value.runs[0]!.receipt).toMatchObject({ executor: 'external:local', outcome: 'passed', verification: 'passed', changedFiles: ['value.txt'] });
    expect(verified).toBe(2); expect(model.requests).toHaveLength(2);
    expect(readFileSync(join(directory, 'tasks.md'), 'utf8')).toContain('- [x] 1.');
  } finally { runner.close(); await runner.idle(); specs.close(); await host.close(); db.close(); rmSync(workspace, { recursive: true, force: true }); }
});
