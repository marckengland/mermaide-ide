import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { Egress } from '@mermaide/egress';
import { Sandbox, profileFromFloors } from '@mermaide/sandbox';
import { Exclusion, PolicyEngine, localGitInfo } from '@mermaide/policy';
import { Snapshot } from '@mermaide/snapshot';
import { defaultIds, type Tool } from '@mermaide/engine';
import { harness, ScriptedModel, call, toolCalls } from '../../../engine/test/support/scripted.ts';
import { ExternalRuntime } from '../../src/external/runtime.ts';
it('reconciles an external launch receipt before ordinary Core recovery can retain its stale permission card', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'mermaide-acp-recover-card-'))), workspace = join(root, 'workspace'), dataDir = join(root, 'data'); mkdirSync(workspace); mkdirSync(dataDir);
  let ran = false;
  const write: Tool = { name: 'write', description: 'write', effect: 'idempotent', inputSchema: {}, timeoutMs: 1000, permissions: () => [{ kind: 'write', target: join(workspace, 'file.txt') }], run: async () => { ran = true; return { output: 'wrong' }; } };
  const model = new ScriptedModel([[call('pending-write', 'write', { path: 'file.txt' }), toolCalls]]), snapshot = new Snapshot({ worktree: workspace, gitdir: join(dataDir, 'snapshot'), git: 'git' });
  const h = harness({ model, tools: [write], policy: { decide: () => 'ask' }, checkpoints: { snapshot } });
  const network = new Egress({ auditLog: join(dataDir, 'audit.jsonl'), localOnly: true }), sandbox = await Sandbox.detect({ egress: network }), exclusion = new Exclusion({ workspace });
  const policy = await PolicyEngine.create({ workspace, userConfigDir: join(root, 'user'), layers: [], git: localGitInfo({ git: 'git' }) });
  const runtime = new ExternalRuntime({ workspace, dataDir, directory: join(dataDir, 'external-agents'), network, sandbox, exclusion, policy, profile: hosts => profileFromFloors(policy.floors, { excluded: exclusion.excludedPaths(), ...(hosts ? { network: hosts } : {}) }), engine: () => h.engine, journal: h.store, snapshot, tools: [], redact: text => text });
  try {
    const session = h.engine.createSession({ model: 'external/pending' }); if (!session.ok) throw new Error(session.error.message);
    const turn = h.engine.turns.submit(session.value.id, { prompt: 'Pending external turn' }); if (!turn.ok) throw new Error(turn.error.message); await h.engine.turns.whenIdle();
    expect(h.engine.turns.listAttention({ session: session.value.id })).toMatchObject({ ok: true, value: [{ status: 'pending' }] });
    expect(await h.engine.changes!.beforeEdit({ sessionId: session.value.id, turnId: turn.value.id })).toMatchObject({ ok: true });
    const id = defaultIds(Date.now).toolCall(), at = new Date().toISOString();
    h.store.insertToolCalls([{ id, turnId: turn.value.id, step: 0, position: 0, providerCallId: id, name: 'acp_execution', args: {}, effect: 'side-effect', idempotencyKey: id, status: 'running', output: 'prepared', isError: false, editedFiles: [], createdAt: at, startedAt: at, endedAt: null }]);
    writeFileSync(join(workspace, 'direct.txt'), 'retained direct edit');
    await runtime.recoverExecutions?.(); h.engine.turns.recover(); await h.engine.turns.whenIdle();
    expect(h.engine.turns.listAttention({ session: session.value.id })).toMatchObject({ ok: true, value: [] });
    expect(h.engine.turns.get(turn.value.id)).toMatchObject({ ok: true, value: { state: 'interrupted' } });
    expect(h.engine.turns.editedFiles(turn.value.id)).toContain('direct.txt'); expect(ran).toBe(false); expect(model.requests).toHaveLength(1);
  } finally { await runtime.close(); await h.engine.close(); h.db.close(); await network.close(); rmSync(root, { recursive: true, force: true }); }
});
