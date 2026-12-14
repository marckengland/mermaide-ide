import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { ExternalRegistry } from '../../src/external/registry.ts';

it('never grants local servers from registry metadata and binds reviewed changes into admission identity', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'mermaide-agent-local-settings-'));
  const network = { fetch: async () => new Response(JSON.stringify({ version: '1.0.0', agents: [{ id: 'public-local', name: 'Public', version: '1', hosts: [], localServers: true, distribution: { npx: { package: 'fake@1.0.0' } } }] })) };
  const registry = new ExternalRegistry({ directory, network });
  try {
    await registry.setPublic(true);
    expect(await registry.localServersAllowed('public-local')).toBe(false);
    const before = registry.admissionIdentity('public-local');
    await registry.setLocalServers('public-local', true);
    expect(registry.admissionIdentity('public-local')).not.toBe(before);
    const reopened = new ExternalRegistry({ directory, network }); expect(await reopened.localServersAllowed('public-local')).toBe(true);
    await registry.setLocalServers('public-local', false); expect(registry.admissionIdentity('public-local')).toBe(before);
    await expect(registry.setLocalServers('missing', true)).rejects.toThrow(/Unknown/);
  } finally { await rm(directory, { recursive: true, force: true }); }
});
