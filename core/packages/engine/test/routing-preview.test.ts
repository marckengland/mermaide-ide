import { expect, it } from 'vitest';
import { defaultPromptLibrary, PromptBuilder, ProviderFailure, type ModelRequest } from '../src/index.ts';
import { harness, ScriptedModel, stop, text } from './support/scripted.ts';

it('estimates the admitted candidate prompt without recording it as the selected prompt', async () => {
  const model = new ScriptedModel([[text('Done'), stop]]);
  let preview: ModelRequest | undefined;
  const h = harness({ model, prompt: new PromptBuilder({ library: defaultPromptLibrary(), family: id => id === 'test/second' ? 'anthropic' : 'openai' }), routing: {
    select: async input => { if (!input.prepare) throw new Error('Candidate context is unavailable'); input.prepare('test/first'); preview = input.prepare('test/second'); return 'test/second'; },
    decisions: () => [], review: () => {},
  } });
  try {
    const result = h.engine.turns.submit(h.sessionId, { prompt: 'Use admitted task guidance', agent: 'spec-task-exec' }); if (!result.ok) throw new Error(result.error.message);
    expect((await h.engine.whenEnded(result.value.id, AbortSignal.timeout(5000)))?.state).toBe('completed');
    expect(model.requests).toHaveLength(1); expect(model.requests[0]?.model).toBe('test/second');
    expect(preview?.system).toBeTruthy(); expect(model.requests[0]?.system).toBe(preview?.system);
    expect(model.requests[0]?.tools).toEqual(preview?.tools);
  } finally { await h.engine.close(); h.db.close(); }
});

it('runs the final routing guard after context construction and before sending the model request', async () => {
  const model = new ScriptedModel([[text('Must not execute'), stop]]);
  const h = harness({ model, routing: { select: async () => 'test/first', decisions: () => [], review: () => {}, preflight: async () => { throw new ProviderFailure({ class: 'invalid_request', retryable: false, message: 'Fixture requires safe compaction before its cliff' }); } } });
  try {
    const result = h.engine.turns.submit(h.sessionId, { prompt: 'Large context' }); if (!result.ok) throw new Error(result.error.message);
    expect((await h.engine.whenEnded(result.value.id, AbortSignal.timeout(5000)))?.state).toBe('failed');
    expect(model.requests).toHaveLength(0);
  } finally { await h.engine.close(); h.db.close(); }
});
