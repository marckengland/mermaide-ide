import { expect, it } from 'vitest';
import { SessionId, TurnId } from '@mermaide/protocol';
import type { ModelRequest } from '@mermaide/engine';
import { ExternalModel } from '../../src/external/model.ts';
import { ExternalUsage, type ExternalUsageReport } from '../../src/external/usage.ts';

it('never counts recovered cumulative totals twice after a backwards report', () => {
  const usage = new ExternalUsage(), reports = [5, 3, 5, 6].map(amount => {
    usage.update({ sessionUpdate: 'usage_update', cost: { amount, currency: 'USD' } });
    return usage.finish({ totalTokens: amount * 20, inputTokens: amount * 10, outputTokens: amount * 10, cachedReadTokens: 0, cachedWriteTokens: 0 });
  });
  expect(reports.map(report => report.providerCostUsd)).toEqual([5, null, 0, 1]);
  expect(reports.map(report => report.tokens.output)).toEqual([50, null, 0, 10]);
  expect(reports.map(report => report.tokens.input)).toEqual([50, null, 0, 10]);
});

it.each(['failure', 'abort'] as const)('retains cost reported before prompt %s exactly once', async mode => {
  const request: ModelRequest = { sessionId: SessionId.parse('ses_00000000000000000000000000'), turnId: TurnId.parse('trn_00000000000000000000000001'), step: 1, model: 'external/fake', messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }], tools: [] };
  const reports: ExternalUsageReport[] = [], controller = new AbortController();
  let reported!: () => void;
  const ready = new Promise<void>(resolve => { reported = resolve; });
  const bridge = new ExternalModel({ before: async () => {}, after: async () => [], journal: () => [], prepare: () => { throw new Error('No callback expected'); }, usage: (_request, report) => { reports.push(report); },
    launch: async input => ({ close: () => {}, prompt: async (_content, signal) => {
      input.update({ sessionId: 'usage-fixture', update: { sessionUpdate: 'usage_update', used: 1, size: 100, cost: { amount: 0.25, currency: 'USD' } } });
      reported();
      if (mode === 'abort') await new Promise<never>((_resolve, reject) => { signal.addEventListener('abort', () => reject(new Error('Aborted fixture')), { once: true }); });
      throw new Error('Disconnected fixture');
    } }),
  });
  try {
    const running = (async () => { for await (const _event of bridge.stream(request, controller.signal)) {} })().catch(error => error);
    await ready; if (mode === 'abort') controller.abort();
    await running; await bridge.close();
    expect(reports).toHaveLength(1);
    expect(reports[0]).toMatchObject({ reported: true, providerCostUsd: 0.25, tokens: { input: null, output: null } });
  } finally { await bridge.close(); }
});
