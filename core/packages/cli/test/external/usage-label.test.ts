import { expect, it } from 'vitest';
import { ExternalUsage, externalUsageSummary } from '../../src/external/usage.ts';

it('does not describe missing usage as a reported zero or a reported figure', () => {
  const output = externalUsageSummary(new ExternalUsage().finish(undefined));
  expect(output).toContain('not reported'); expect(output).not.toContain('Usage reported by the agent'); expect(output).not.toContain('$0');
});
it('labels foreign-currency figures as cumulative agent reports rather than missing costs', () => {
  const usage = new ExternalUsage(); usage.update({ sessionUpdate: 'usage_update', cost: { amount: 4, currency: 'EUR' } });
  const output = externalUsageSummary(usage.finish(undefined));
  expect(output).toContain('4 EUR'); expect(output).toContain('cumulative'); expect(output).toContain('reported by the agent'); expect(output).toContain('unknown');
});
it('retains an explicitly reported zero USD charge', () => {
  const usage = new ExternalUsage(); usage.update({ sessionUpdate: 'usage_update', cost: { amount: 0, currency: 'USD' } });
  const output = externalUsageSummary(usage.finish(undefined)); expect(output).toContain('$0.000000 USD'); expect(output).not.toContain('not reported');
});
