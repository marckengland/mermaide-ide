import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { ExternalRegistry } from '../../src/external/registry.ts';

it('persists one notice acknowledgement for the exact agent source and refuses stale consent', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'mermaide-agent-notice-'));
  const network = { fetch: async () => { throw new Error('offline'); } };
  const registry = new ExternalRegistry({ directory, network });
  try {
    const entry = await registry.add({ id: 'local-notice', name: 'Local', command: '/agent/one', args: ['acp'], hosts: [] });
    expect(await registry.noticeAccepted(entry.id, entry.fingerprint)).toBe(false);
    await expect(registry.acceptNotice(entry.id, '0'.repeat(64))).rejects.toThrow(/changed/);
    await registry.acceptNotice(entry.id, entry.fingerprint);
    const reopened = new ExternalRegistry({ directory, network });
    expect(await reopened.noticeAccepted(entry.id, entry.fingerprint)).toBe(true);
    const file = join(directory, 'settings.json'); const settings = JSON.parse(await readFile(file, 'utf8'));
    settings.commands[0].command = '/agent/replacement'; await writeFile(file, JSON.stringify(settings));
    const replacement = (await reopened.list()).agents.find(agent => agent.id === entry.id)!;
    expect(await reopened.noticeAccepted(entry.id, replacement.fingerprint)).toBe(false);
    expect(JSON.stringify(settings)).not.toMatch(/API_KEY|credential|token/i);
  } finally { await rm(directory, { recursive: true, force: true }); }
});
