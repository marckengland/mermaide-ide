import { expect, it } from 'vitest';
import { harness, ScriptedModel } from './support/scripted.ts';
import { TurnId } from '@mermaide/protocol';

it('resolves a host-owned fixed-choice question without a tool call or credential input', async () => {
  const h = harness({ model: new ScriptedModel([]) });
  try {
    const raised = h.engine.turns.raiseAttention({ kind: 'question', sessionId: h.sessionId, source: 'external-auth:fixture', summary: 'Choose the agent-owned login flow', options: [{ id: 'browser', label: 'Agent browser login' }, { id: 'cancel', label: 'Cancel' }], detail: { toolCallId: null, question: 'Choose the agent-owned login flow' } });
    if (!raised.ok) throw new Error(raised.error.message);
    expect(raised.value.allowText).toBe(false);
    expect((await h.engine.turns.answerAttention(raised.value.id, { text: 'must not accept credentials' })).ok).toBe(false);
    const answered = await h.engine.turns.answerAttention(raised.value.id, { optionId: 'browser' });
    expect(answered).toMatchObject({ ok: true, value: { status: 'answered', answer: { optionId: 'browser' } } });
    expect(await h.engine.turns.whenResolved(raised.value.id)).toMatchObject({ status: 'answered' });
    expect(h.store.toolCallsForTurn(TurnId.parse('trn_00000000000000000000000000'))).toEqual([]);
  } finally { await h.engine.close(); h.db.close(); }
});
