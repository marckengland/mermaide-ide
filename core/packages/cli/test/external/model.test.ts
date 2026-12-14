import { expect, it } from 'vitest';
import { SessionId, TurnId } from '@mermaide/protocol';
import { ExternalModel } from '../../src/external/model.ts';
import type { ToolCallRecord } from '@mermaide/storage';
import type { ModelRequest } from '@mermaide/engine';
const request: ModelRequest = { sessionId: SessionId.parse('ses_00000000000000000000000000'), turnId: TurnId.parse('trn_00000000000000000000000001'), step: 1, model: 'external/fake', messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }], tools: [] };
it('yields a Core tool boundary and returns the callback only after its journal settles', async () => {
  let callback: ((method: string, params: Record<string, unknown>) => Promise<unknown>) | undefined;
  let resolved = false, closed = false, before = 0, calls: ToolCallRecord[] = [];
  const bridge = new ExternalModel({
    before: async () => { before++; }, after: async () => [], journal: () => calls,
    prepare: () => ({ tool: { name: 'read', description: 'read', effect: 'read-only', timeoutMs: 1000, inputSchema: {}, permissions: () => [{ kind: 'read', target: 'a' }], run: async () => ({ output: 'safe' }) }, args: { path: 'a' }, response: output => ({ content: output.output }) }),
    launch: async input => { callback = input.callback; return { prompt: async () => { const value = await callback!('fs/read_text_file', { path: '/work/a' }); resolved = true; expect(value).toEqual({ content: 'safe' }); return { stopReason: 'end_turn' }; }, close: () => { closed = true; } }; },
  });
  const events = []; for await (const event of bridge.stream(request, new AbortController().signal)) events.push(event);
  const call = events.find(event => event.type === 'tool-call'); expect(call?.type).toBe('tool-call');
  if (!call || call.type !== 'tool-call') throw new Error('missing call');
  expect(events.at(-1)).toEqual({ type: 'finish', reason: 'tool-calls' }); expect(resolved).toBe(false); expect(before).toBe(1);
  const result = await bridge.tool.run(call.args, { sessionId: request.sessionId, turnId: request.turnId, callId: 'tc_1', idempotencyKey: '1', signal: new AbortController().signal });
  expect(resolved).toBe(false);
  calls = [{ id: 'tc_1', turnId: request.turnId, step: 1, position: 0, providerCallId: call.callId, name: call.name, args: call.args, effect: 'read-only', idempotencyKey: '1', status: 'completed', output: result.output, isError: false, editedFiles: [], createdAt: new Date().toISOString(), startedAt: null, endedAt: null }];
  const rest = []; for await (const event of bridge.stream({ ...request, step: 2 }, new AbortController().signal)) rest.push(event);
  expect(resolved).toBe(true); expect(closed).toBe(true); expect(rest.at(-1)).toEqual({ type: 'finish', reason: 'stop' });
});
it('refuses to resume an external process after a Core restart', async () => {
  let launched = false;
  const bridge = new ExternalModel({ before: async () => {}, after: async () => [], journal: () => [], prepare: () => { throw new Error('unused'); }, launch: async () => { launched = true; throw new Error('unused'); } });
  await expect(async () => { for await (const _event of bridge.stream({ ...request, step: 2 }, new AbortController().signal)) {} }).rejects.toThrow(/interrupted/);
  expect(launched).toBe(false);
});
it.each(['already', 'during', 'immediate'])('does not launch after cancellation %s startup admission', async timing => {
  let enter!: () => void, admit!: () => void, launched = 0, prompted = 0;
  const entered = new Promise<void>(resolve => { enter = resolve; }), admission = new Promise<void>(resolve => { admit = resolve; });
  const bridge = new ExternalModel({ before: async () => { enter(); await admission; }, after: async () => [], journal: () => [], prepare: () => { throw new Error('unused'); }, launch: async () => { launched++; return { prompt: async () => { prompted++; return { stopReason: 'end_turn' }; }, close: () => {} }; } });
  const controller = new AbortController(); if (timing === 'already') controller.abort();
  const running = (async () => { for await (const _event of bridge.stream(request, controller.signal)) {} })().catch(error => error as Error);
  if (timing === 'during') { await entered; controller.abort(); }
  if (timing === 'immediate') controller.abort();
  admit();
  try { await running; expect(launched).toBe(0); expect(prompted).toBe(0); }
  finally { await bridge.close(); }
});
it('preserves an explicit user stop when the external lease closes during admission', async () => {
  const { harness } = await import('../../../engine/test/support/scripted.ts');
  let bridge!: ExternalModel, enter!: () => void, admit!: () => void;
  const entered = new Promise<void>(resolve => { enter = resolve; }), admission = new Promise<void>(resolve => { admit = resolve; });
  const h = harness({ model: { stream: (current, signal) => bridge.stream(current, signal) }, toolSource: { tools: () => bridge ? [bridge.tool] : [] } });
  bridge = new ExternalModel({ before: async () => { enter(); await admission; }, after: async () => [], journal: () => [], prepare: () => { throw new Error('unused'); }, interrupt: current => { h.engine.turns.interruptExternalTurn(current.turnId, 'external-stop-marker'); }, launch: async () => { throw new Error('must not launch'); } });
  try {
    const turn = h.engine.turns.submit(h.sessionId, { prompt: 'Wait for admission' }); if (!turn.ok) throw new Error(turn.error.message);
    await entered; expect(h.engine.turns.abort(turn.value.id).ok).toBe(true); admit(); await h.engine.turns.whenIdle();
    expect(JSON.stringify(h.store.history(h.sessionId))).toContain('on purpose'); expect(JSON.stringify(h.store.history(h.sessionId))).not.toContain('external-stop-marker');
  } finally { admit(); await bridge.close(); await h.engine.close(); h.db.close(); }
});
