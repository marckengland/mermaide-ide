import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { ToolOutputStore } from '@mermaide/tools';
import { HookService } from '@mermaide/hooks';
import { harness } from '../../../engine/test/support/scripted.ts';
import { setup, hookItem, command } from '../../../hooks/test/support.ts';
import { ExternalModel } from '../../src/external/model.ts';
it('applies the existing native write hook matcher and top-level input to an ACP write', async () => {
  const env = await setup(), file = join(env.ws, 'file.txt'); writeFileSync(file, 'before'); let ran = false, denied = false;
  const hooks = new HookService({ workspace: env.ws, engine: env.engine([hookItem('block', [command('deny', 'PreToolUse', 'cat > hook-input.json; echo blocked >&2; exit 2', { matcher: 'write' })])]) });
  let bridge!: ExternalModel;
  const h = harness({ model: { stream: (request, signal) => bridge.stream(request, signal) }, hooks, toolSource: { tools: () => bridge ? [bridge.tool] : [] } });
  bridge = new ExternalModel({ before: async () => {}, after: async () => [], journal: turn => h.store.toolCallsForTurn(turn), prepare: () => ({ tool: { name: 'write', description: 'write', effect: 'idempotent', timeoutMs: 1000, inputSchema: {}, permissions: () => [{ kind: 'write', target: file }], run: async () => { ran = true; writeFileSync(file, 'changed'); return { output: 'written' }; } }, args: { path: file, content: 'changed' }, response: () => ({}) }), launch: async input => ({ prompt: async () => { await input.callback('fs/write_text_file', {}).catch(() => { denied = true; }); input.update({ sessionId: 'remote', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'finished' } } }); return { stopReason: 'end_turn' }; }, close: () => {} }) });
  try {
    const started = h.engine.turns.submit(h.sessionId, { prompt: 'Write fixture' }); if (!started.ok) throw new Error(started.error.message); await h.engine.turns.whenIdle();
    expect(ran).toBe(false); expect(denied).toBe(true); expect(readFileSync(file, 'utf8')).toBe('before');
    expect(JSON.parse(readFileSync(join(env.ws, 'hook-input.json'), 'utf8'))).toMatchObject({ tool_name: 'write', tool_input: { path: file, content: 'changed' } });
  } finally { await bridge.close(); await h.engine.close(); h.db.close(); rmSync(env.base, { recursive: true, force: true }); }
});
it.each(['feedback', 'large'])('returns a complete redacted ACP response after real Core %s handling', async mode => {
  const env = await setup(), secret = 'wire-secret-canary', original = (mode === 'large' ? 'bounded file contents '.repeat(1000) : 'small file ') + secret;
  env.redactor.remember('wire-fixture', secret); writeFileSync(join(env.ws, 'file.txt'), original);
  const hooks = new HookService({ workspace: env.ws, engine: env.engine([hookItem('post', [command('feedback', 'PostToolUse', 'cat > post-input.json; echo post-hook-marker >&2; exit 2', { matcher: 'read' })])]) });
  const store = new ToolOutputStore({ directory: join(env.base, 'output'), workspace: env.ws, redact: text => env.redactor.redact(text).text, readAccess: () => ({ allowed: true }), admissionIdentity: () => ({ identity: 'fixture', complete: true }) });
  let bridge!: ExternalModel, received: unknown, prompts = 0;
  const h = harness({ model: { stream: (request, signal) => bridge.stream(request, signal) }, hooks, redactor: env.redactor, captureToolOutput: input => store.capture(input), toolOutputAdmission: () => store.admissionIdentity(), toolSource: { tools: () => bridge ? [bridge.tool] : [] } });
  bridge = new ExternalModel({ before: async () => {}, after: async () => [], journal: turn => h.store.toolCallsForTurn(turn), prepare: () => ({ tool: { name: 'read', description: 'read', effect: 'read-only', timeoutMs: 1000, inputSchema: {}, permissions: () => [{ kind: 'read', target: join(env.ws, 'file.txt') }], run: async () => ({ output: JSON.stringify({ content: original }), sourcePath: 'file.txt' }) }, args: { path: 'file.txt' }, response: output => JSON.parse(output.output) }), launch: async input => ({ prompt: async () => { if (++prompts === 1) received = await input.callback('fs/read_text_file', {}).catch(() => 'callback failed'); input.update({ sessionId: 'remote', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'finished' } } }); return { stopReason: 'end_turn' }; }, close: () => {} }) });
  try {
    const started = h.engine.turns.submit(h.sessionId, { prompt: 'Read fixture' }); if (!started.ok) throw new Error(started.error.message); await h.engine.turns.whenIdle();
    expect(received).toEqual({ content: env.redactor.redact(original).text });
    expect(existsSync(join(env.ws, 'post-input.json'))).toBe(true);
    const calls = h.store.toolCallsForTurn(started.value.id); expect(calls[0]?.status).toBe('completed'); expect(calls[0]?.output).toContain('post-hook-marker');
    if (mode === 'large') expect(calls[0]?.output).toContain('output_query');
    expect(JSON.stringify(received)).not.toContain(secret); expect(JSON.stringify(received)).not.toContain('post-hook-marker');
  } finally { await bridge.close(); await h.engine.close(); h.db.close(); rmSync(env.base, { recursive: true, force: true }); }
});
