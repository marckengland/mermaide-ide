import type { CatalogService } from '@mermaide/catalog';
import { scorecardTrusted, wilsonLowerBound } from '@mermaide/engine';
import { PutRouting, RoutingReport, type AutoRoutingPort } from '@mermaide/protocol';
import { acquireExclusiveLock, type createRoutingScorecardStore } from '@mermaide/storage';

/** All cooperating models.yaml writers share this lock across workspaces. */
export function withModelSettingsLock<T>(path: string, run: () => T): T {
  const lock = acquireExclusiveLock(path);
  if (!lock) throw Object.assign(new Error('Model settings are busy; retry after reloading.'), { code: 'conflict' });
  try { return run(); } finally { lock.release(); }
}
export function routingControls(input: { catalog: CatalogService; scorecard: ReturnType<typeof createRoutingScorecardStore>; lockFile: string }): AutoRoutingPort {
  const get = async (): Promise<RoutingReport> => {
    const config = input.catalog.routingConfig(), counts = input.scorecard.counts();
    return RoutingReport.parse({ ...config, truncated: counts.length > 1000, rows: counts.slice(0, 1000).map(row => ({ ...row, lowerBound: wilsonLowerBound(row.agreements, row.samples), trusted: scorecardTrusted(row, { minimumSamples: config.effective.minimumAgreementSamples, minimumAgreement: config.effective.minimumAgreement }) })) });
  };
  return { get, put: async value => {
    const parsed = PutRouting.parse(value);
    withModelSettingsLock(input.lockFile, () => {
      const result = input.catalog.setRouting(parsed.settings, parsed.revision);
      if (!result.ok) throw Object.assign(new Error(result.message), { code: /changed|reload/.test(result.message) ? 'conflict' : 'invalid_input' });
    });
    return get();
  } };
}
