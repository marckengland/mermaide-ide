import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { defaultIds, type ModelRequest, type ToolContext } from '@mermaide/engine';
import type { ProcessInfo } from '@mermaide/protocol';
import { externalCallbacks } from '../../src/external/callbacks.ts';
it('supports owned terminal lifecycle including the workspace root and denies foreign handles and environment injection', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'mermaide-acp-terminal-'))), ids = defaultIds(Date.now);
  const request: ModelRequest = { sessionId: ids.session(), turnId: ids.turn(), step: 1, messages: [], tools: [] };
  const context: ToolContext = { sessionId: request.sessionId, turnId: request.turnId, callId: ids.toolCall(), idempotencyKey: 'terminal', signal: new AbortController().signal };
  const process: ProcessInfo = { id: 'proc_' + 'a'.repeat(32), sessionId: request.sessionId, command: 'echo', cwd: root, pid: 123, state: 'exited', startedAt: new Date().toISOString(), endedAt: new Date().toISOString(), exitCode: 0, signal: null, keep: false, ports: [], outputTail: 'done' };
  const starts: unknown[] = [], stopped: string[] = [];
  const prepare = externalCallbacks({ workspace: root, admitted: () => true, tools: [], processes: { start: async input => { starts.push(input); return process; }, output: () => ({ process, output: 'done', truncated: false }), stop: async id => { stopped.push(id); return process; } } });
  const run = async (method: string, params: Record<string, unknown>) => { const op = prepare(method, params, request); return op.response(await op.tool.run(op.args, context)); };
  try {
    expect(await run('terminal/create', { command: 'echo', args: ['two words'], cwd: root })).toEqual({ terminalId: process.id });
    expect(starts[0]).toMatchObject({ command: "'echo' 'two words'", cwd: root });
    expect(await run('terminal/output', { terminalId: process.id })).toMatchObject({ output: 'done', truncated: false, exitStatus: { exitCode: 0 } });
    expect(await run('terminal/wait_for_exit', { terminalId: process.id })).toEqual({ exitCode: 0 });
    await run('terminal/kill', { terminalId: process.id }); await run('terminal/release', { terminalId: process.id }); expect(stopped).toEqual([process.id, process.id]);
    expect(() => prepare('terminal/output', { terminalId: process.id }, request)).toThrow(/belong/);
    expect(() => prepare('terminal/create', { command: 'echo', env: [{ name: 'NODE_OPTIONS', value: '--require=unsafe' }] }, request)).toThrow();
    expect(() => prepare('terminal/output', { terminalId: 'proc_foreign' }, request)).toThrow(/belong/);
    await run('terminal/create', { command: 'echo', outputByteLimit: 2 });
    expect(await run('terminal/output', { terminalId: process.id })).toMatchObject({ output: 'ne', truncated: true });
  } finally { rmSync(root, { recursive: true, force: true }); }
});
