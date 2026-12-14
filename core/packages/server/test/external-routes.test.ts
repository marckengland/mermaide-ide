import { rmSync } from 'node:fs';
import { expect, it } from 'vitest';
import { Keychain } from '@mermaide/keychain';
import { ProviderDirectory } from '@mermaide/providers';
import { openTelemetryStore } from '@mermaide/telemetry';
import { createServer, listenLoopback } from '../src/server.ts';
import { memoryBackend } from '../../keychain/test/support/memory.ts';
import { harness, ScriptedModel } from '../../engine/test/support/scripted.ts';
import { testCatalog } from './support/catalog.ts';
it('authenticates discovery and install controls, validates source identity and makes no provider call', async () => {
  const model = new ScriptedModel([]), h = harness({ model }), token = 'd'.repeat(43);
  const { service: catalog, egress, dir } = testCatalog(), secrets = new Keychain({ backend: memoryBackend() }), telemetry = openTelemetryStore(':memory:');
  const calls: unknown[] = [], inventory = { public: false, agents: [] };
  const app = createServer({ engine: h.engine, token, version: '0.0.0', catalog, secrets, telemetry, providers: new ProviderDirectory({ catalog: catalog.catalog, keychain: secrets, egress, env: {} }), status: { workspace: dir, workspaceHash: '0'.repeat(32), pid: 1, startedAt: '2026-11-05T00:00:00.000Z' }, externalAgents: {
    inventory: async () => inventory, settings: async value => { calls.push(value); return inventory; }, add: async value => { calls.push(value); return inventory; }, install: async (id, value) => { calls.push([id, value]); return inventory; },
  } });
  try {
    const base = `http://127.0.0.1:${await listenLoopback(app, 0)}/mermaide/v1/external-agents`;
    const send = (suffix: string, method: string, body?: unknown) => fetch(base + suffix, { method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
    expect((await fetch(base)).status).toBe(401);
    expect(await (await send('', 'GET')).json()).toEqual(inventory);
    expect((await send('/settings', 'PUT', { public: true })).status).toBe(200);
    expect((await send('/custom', 'POST', { id: 'local', name: 'Local', command: '/bin/local', args: ['acp'], hosts: [] })).status).toBe(200);
    expect((await send('/local/install', 'POST', { fingerprint: 'a'.repeat(64) })).status).toBe(200);
    expect((await send('/local/install', 'POST', {})).status).toBe(400);
    expect(calls).toHaveLength(3); expect(model.requests).toHaveLength(0);
  } finally { await app.close(); await h.engine.close(); await egress.close(); telemetry.close(); h.db.close(); rmSync(dir, { recursive: true, force: true }); }
});
