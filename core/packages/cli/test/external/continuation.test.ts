import { expect, it } from 'vitest';
import { NO_HOOK_CAUSE, type ToolHooks } from '@mermaide/engine';
import { harness } from '../../../engine/test/support/scripted.ts';
import { ExternalModel } from '../../src/external/model.ts';
it.each(['callback', 'final', 'stop'])('delivers %s continuation input without pretending it was a Core restart', async boundary => {
  let bridge!: ExternalModel, entered!: () => void, finish!: () => void, calls = 0, stops = 0;
  const ready = new Promise<void>(resolve => { entered = resolve; }), gate = new Promise<void>(resolve => { finish = resolve; }), prompts: string[] = [];
  const hooks: ToolHooks = { preToolUse: async () => ({ decision: 'allow' }), postToolUse: async () => ({ feedback: null }), stop: async () => boundary === 'stop' && stops++ === 0 ? { decision: 'continue', reason: 'continuation-marker', cause: NO_HOOK_CAUSE } : { decision: 'stop' } };
  const h = harness({ model: { stream: (request, signal) => bridge.stream(request, signal) }, hooks, toolSource: { tools: () => bridge ? [bridge.tool] : [] } });
  bridge = new ExternalModel({ before: async () => {}, after: async () => [], journal: turn => h.store.toolCallsForTurn(turn), prepare: () => ({ tool: { name: 'read', description: 'read', effect: 'read-only', timeoutMs: 5000, inputSchema: {}, permissions: () => [], run: async () => { entered(); await gate; return { output: '{}' }; } }, args: {}, response: () => ({}) }), launch: async input => ({ prompt: async content => {
    prompts.push(JSON.stringify(content));
    if (++calls === 1 && boundary === 'callback') await input.callback('fs/read_text_file', {});
    if (calls === 1 && boundary === 'final') expect(h.engine.turns.steer(h.sessionId, { prompt: 'continuation-marker', operationKey: 'late-steer' }).ok).toBe(true);
    input.update({ sessionId: 'remote', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'segment reply' } } }); return { stopReason: 'end_turn' };
  }, close: () => {} }) });
  try {
    const started = h.engine.turns.submit(h.sessionId, { prompt: 'Initial fixture' }); if (!started.ok) throw new Error(started.error.message);
    if (boundary === 'callback') { await ready; expect(h.engine.turns.steer(h.sessionId, { prompt: 'continuation-marker', operationKey: 'callback-steer' }).ok).toBe(true); finish(); }
    await h.engine.turns.whenIdle();
    expect(h.engine.turns.get(started.value.id)).toMatchObject({ ok: true, value: { state: 'completed' } });
    expect(prompts.length).toBeGreaterThanOrEqual(2); expect(prompts.slice(1).some(value => value.includes('continuation-marker'))).toBe(true);
    if (boundary !== 'stop') expect(h.store.steersForTurn(started.value.id)).toMatchObject([{ status: 'injected' }]);
  } finally { finish(); await bridge.close(); await h.engine.close(); h.db.close(); }
});
