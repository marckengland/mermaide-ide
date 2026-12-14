import { expect, it } from 'vitest';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { Keychain } from '@mermaide/keychain';
import { ProviderDirectory } from '@mermaide/providers';
import { openTelemetryStore } from '@mermaide/telemetry';
import { RoutingReport } from '@mermaide/protocol';
import { routingControls } from '../../cli/src/routing-controls.ts';
import { createRoutingScorecardStore } from '@mermaide/storage';
import { memoryBackend } from '../../keychain/test/support/memory.ts';
import { harness } from '../../engine/test/support/scripted.ts';
import { testCatalog } from './support/catalog.ts';
import { createServer, listenLoopback } from '../src/server.ts';
it('authenticates routing controls and validates confidence floors without starting a turn', async () => {
  const h = harness({}), token = 'a'.repeat(43), { service: catalog, egress, dir } = testCatalog();
  const secrets = new Keychain({ backend: memoryBackend() }), telemetry = openTelemetryStore(join(dir, 'telemetry.db'));
  const routing = routingControls({ catalog, scorecard: createRoutingScorecardStore(h.db), lockFile: join(dir, 'models.lock') });
  const server = createServer({ engine: h.engine, catalog, secrets, telemetry, routing, token, version: '0.0.0', providers: new ProviderDirectory({ catalog: catalog.catalog, keychain: secrets, egress, env: {} }), status: { workspace: dir, workspaceHash: '0'.repeat(32), pid: 1, startedAt: '2026-11-05T00:00:00.000Z' } });
  try {
    const base = `http://127.0.0.1:${await listenLoopback(server, 0)}/mermaide/v1/routing`;
    expect((await fetch(base)).status).toBe(401);
    const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
    const report = RoutingReport.parse(await (await fetch(base, { headers })).json());
    expect(report.effective.auto).toBe(false); expect(report.rows).toEqual([]);
    const body = { revision: report.revision, settings: { ...report.user, auto: true, reviewSampleRate: 0 } };
    expect((await fetch(base, { method: 'PUT', headers, body: JSON.stringify(body) })).status).toBe(200);
    expect((await fetch(base, { method: 'PUT', headers, body: JSON.stringify(body) })).status).toBe(409);
    expect((await fetch(base, { method: 'PUT', headers, body: JSON.stringify({ ...body, settings: { ...body.settings, minimumAgreementSamples: 19 } }) })).status).toBe(400);
    expect(h.engine.turns.list(h.sessionId)).toMatchObject({ ok: true, value: [] });
  } finally { await server.close(); await h.engine.close(); await egress.close(); telemetry.close(); h.db.close(); rmSync(dir, { recursive: true, force: true }); }
});
