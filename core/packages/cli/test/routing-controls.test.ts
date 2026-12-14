import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, expect, it } from 'vitest';
import { CatalogService } from '@mermaide/catalog';
import type { Egress } from '@mermaide/egress';
import { acquireExclusiveLock, createRoutingScorecardStore, migrate, openDatabase } from '@mermaide/storage';
import { RoutingReport } from '@mermaide/protocol';
import { routingControls } from '../src/routing-controls.ts';
const releases: (() => void)[] = [];
afterEach(() => { for (const fn of releases.splice(0).reverse()) fn(); });
function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'routing-controls-')); releases.push(() => rmSync(root, { recursive: true, force: true }));
  const userPath = join(root, 'models.yaml'); writeFileSync(userPath, 'version: 1\nroles: { default: [test/model] }\n');
  const catalog = new CatalogService({ bundledPath: undefined, userPath, feed: { url: 'https://catalog.invalid', cacheDir: root, trustedKeys: [] }, egress: {} as Egress });
  const db = openDatabase(':memory:'); releases.push(() => { db.close(); }); migrate(db);
  return { root, catalog, port: routingControls({ catalog, scorecard: createRoutingScorecardStore(db), lockFile: join(root, 'settings.lock') }) };
}
it('reports defaults without model calls and rejects stale settings saves', async () => {
  const h = fixture(), before = RoutingReport.parse(await h.port.get());
  expect(before.effective).toMatchObject({ auto: false, reviewSampleRate: 0.1, minimumAgreementSamples: 20, minimumAgreement: 0.85 });
  expect(before.rows).toEqual([]); expect(before.truncated).toBe(false);
  const after = await h.port.put({ revision: before.revision, settings: { ...before.user, auto: true, reviewSampleRate: 0 } });
  expect(after.effective.auto).toBe(true);
  await expect(h.port.put({ revision: before.revision, settings: before.user })).rejects.toThrow(/changed|reload/i);
});
it('fails safely when another Core owns the shared settings lock', async () => {
  const h = fixture(), before = await h.port.get(), lock = acquireExclusiveLock(join(h.root, 'settings.lock'))!;
  try { await expect(h.port.put({ revision: before.revision, settings: { ...before.user, auto: true } })).rejects.toThrow(/busy/i); }
  finally { lock.release(); }
  expect((await h.port.get()).effective.auto).toBe(false);
});
