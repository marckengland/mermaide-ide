import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { ExternalRegistry } from '../../src/external/registry.ts';

const dirs: string[] = [];
afterEach(async () => { await Promise.all(dirs.splice(0).map(path => rm(path, { recursive: true, force: true }))); });
async function setup() {
  const directory = await mkdtemp(join(tmpdir(), 'mermaide-external-')); dirs.push(directory);
  let calls = 0, now = 1_800_000_000_000;
  const network = { fetch: async () => { calls++; return new Response(JSON.stringify({ version: '1.0.0', agents: [{ id: 'public-agent', name: 'Public', version: '1.0.0', distribution: { npx: { package: 'public-agent@1.0.0' } } }] })); } };
  const registry = new ExternalRegistry({ directory, network, clock: () => now });
  return { registry, directory, calls: () => calls, advance: () => { now += 86_400_001; } };
}
it('lists all seven curated agents offline and fetches public entries only after explicit opt-in, once per day', async () => {
  const h = await setup();
  expect((await h.registry.list()).agents.map(a => a.id)).toEqual(['claude', 'codex', 'cursor', 'gemini', 'kiro', 'opencode', 'goose']);
  expect(h.calls()).toBe(0);
  await h.registry.setPublic(true);
  expect((await h.registry.list()).agents.some(a => a.id === 'public-agent')).toBe(true);
  await h.registry.list(); expect(h.calls()).toBe(1);
  h.advance(); await h.registry.list(); expect(h.calls()).toBe(2);
  await h.registry.setPublic(false); expect((await h.registry.list()).agents).toHaveLength(7);
});
it('persists custom argv commands without shell parsing and binds install selection to exact metadata', async () => {
  const h = await setup();
  const added = await h.registry.add({ id: 'local', name: 'Local', command: '/usr/local/bin/local-agent', args: ['--acp', 'two words'], hosts: [] });
  expect(await h.registry.resolve('local', added.fingerprint)).toMatchObject({ command: '/usr/local/bin/local-agent', args: ['--acp', 'two words'] });
  await expect(h.registry.resolve('local', '0'.repeat(64))).rejects.toThrow(/changed/);
  const reopened = new ExternalRegistry({ directory: h.directory, network: { fetch: async () => { throw new Error('offline'); } } });
  expect((await reopened.list()).agents.find(a => a.id === 'local')).toMatchObject({ source: 'custom' });
  await expect(h.registry.add({ id: 'codex', name: 'Spoof', command: 'other', args: [], hosts: [] })).rejects.toThrow(/exists/);
});
it('does not silently trust a corrupted cache or hide a public refresh failure', async () => {
  const h = await setup(); await h.registry.setPublic(true); await h.registry.list();
  const offline = new ExternalRegistry({ directory: h.directory, clock: () => 1_900_000_000_000, network: { fetch: async () => { throw new Error('sensitive remote detail'); } } });
  const result = await offline.list();
  expect(result.agents.some(a => a.id === 'public-agent')).toBe(true);
  expect(result.warning).toBe('Public registry refresh failed; showing the last validated cache.');
});
it('keeps reviewed host overrides separate from executable identity and rejects unknown agents', async () => {
  const h = await setup(), first = (await h.registry.list()).agents[0]!;
  await h.registry.setHosts(first.id, ['api.example.com']);
  const updated = (await h.registry.list()).agents.find(entry => entry.id === first.id)!;
  expect(updated.hosts).toEqual(['api.example.com']); expect(updated.fingerprint).toBe(first.fingerprint);
  await expect(h.registry.setHosts('missing', ['api.example.com'])).rejects.toThrow(/unknown/i);
  await expect(h.registry.setHosts(first.id, ['https://unsafe.example/path'])).rejects.toThrow();
});
