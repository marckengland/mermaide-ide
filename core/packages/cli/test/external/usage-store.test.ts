import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { openTelemetryStore } from '@mermaide/telemetry';
import { SessionId, TurnId } from '@mermaide/protocol';
import { ExternalUsage } from '../../src/external/usage.ts';
import { externalUsageCall } from '../../src/external/usage-call.ts';

it('persists reported usage and explicit unknown costs with task attribution across telemetry restart', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'mermaide-agent-usage-')), file = join(directory, 'telemetry.db');
  let store = openTelemetryStore(file);
  try {
    const usage = new ExternalUsage(); usage.update({ sessionUpdate: 'usage_update', cost: { amount: 0.25, currency: 'USD' }, _meta: { secret: 'PRIVATE_USAGE_CANARY' } });
    const request = { sessionId: SessionId.parse('ses_00000000000000000000000000'), turnId: TurnId.parse('trn_00000000000000000000000000'), step: 1, model: 'external/local' };
    const report = usage.finish({ totalTokens: 12, inputTokens: 10, outputTokens: 2, cachedReadTokens: 0, cachedWriteTokens: 0 });
    const call = externalUsageCall(request, report, { workspaceHash: 'fixture', at: new Date('2026-11-05T00:00:00Z'), attribution: { specId: 'kiro/example', taskId: 'kiro/example#1.1', agentRunId: 'fixture-run' } });
    const reported = store.record(call), missing = store.record(externalUsageCall({ ...request, step: 2 }, usage.finish(undefined), { workspaceHash: 'fixture', at: new Date('2026-11-05T00:00:01Z') }));
    store.close(); store = openTelemetryStore(file);
    expect(store.call(reported)).toMatchObject({ source: 'agent-reported', model: 'external/local', provider_cost_usd: 0.25, cost_usd: null, cost_complete: 0, input_tokens: 10, output_tokens: 2 });
    expect(store.call(missing)).toMatchObject({ source: 'agent-reported', provider_cost_usd: null, cost_usd: null, input_tokens: null, output_tokens: null, usage_complete: 0 });
    const exported = store.exportCsv({ workspaceHash: 'fixture' });
    expect(exported.csv).toContain('kiro/example#1.1'); expect(exported.csv).toContain('agent-reported');
    expect(exported.csv).not.toContain('PRIVATE_USAGE_CANARY');
  } finally { store.close(); await rm(directory, { recursive: true, force: true }); }
});
