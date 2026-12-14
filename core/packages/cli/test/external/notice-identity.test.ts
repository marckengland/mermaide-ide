import { mkdtemp, writeFile, rm, symlink, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { ExternalRegistry } from '../../src/external/registry.ts';

it.each(['executable', 'script', 'symlink'] as const)('invalidates persisted notice consent after replacing a custom %s', async kind => {
  const directory = await mkdtemp(join(tmpdir(), 'mermaide-notice-identity-')), file = join(directory, 'peer.mjs'), other = join(directory, 'other.mjs'), link = join(directory, 'peer-link');
  const network = { fetch: async () => { throw new Error('Offline fixture'); } };
  try {
    await writeFile(file, 'original', { mode: 0o700 }); await writeFile(other, 'replacement', { mode: 0o700 });
    if (kind === 'symlink') await symlink(file, link);
    const registry = new ExternalRegistry({ directory: join(directory, 'registry'), network });
    const entry = await registry.add({ id: 'local-identity', name: 'Local', command: kind === 'script' ? process.execPath : kind === 'symlink' ? link : file, args: kind === 'script' ? [file] : [], hosts: [] });
    await registry.acceptNotice(entry.id, entry.fingerprint);
    expect(await registry.noticeAccepted(entry.id, entry.fingerprint)).toBe(true);
    if (kind === 'symlink') { await unlink(link); await symlink(other, link); }
    else await writeFile(file, 'replacement');
    const reopened = new ExternalRegistry({ directory: join(directory, 'registry'), network });
    expect(await reopened.noticeAccepted(entry.id, entry.fingerprint)).toBe(false);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

it('refuses to acknowledge a replacement that appears while its notice is open', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'mermaide-notice-open-')), file = join(directory, 'agent');
  const registry = new ExternalRegistry({ directory: join(directory, 'registry'), network: { fetch: async () => { throw new Error('Offline fixture'); } } });
  try {
    await writeFile(file, 'original', { mode: 0o700 });
    const entry = await registry.add({ id: 'notice-open', name: 'Local', command: file, args: [], hosts: [] });
    const identity = await registry.noticeIdentity(entry.id, entry.fingerprint);
    await writeFile(file, 'replacement');
    await expect(registry.acceptNotice(entry.id, entry.fingerprint, identity)).rejects.toThrow(/changed/);
    expect(await registry.noticeAccepted(entry.id, entry.fingerprint)).toBe(false);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

it('invalidates consent when PATH selects another executable', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'mermaide-notice-path-')), first = join(directory, 'first'), second = join(directory, 'second'), previousPath = process.env.PATH;
  const { mkdir } = await import('node:fs/promises');
  const registry = new ExternalRegistry({ directory: join(directory, 'registry'), network: { fetch: async () => { throw new Error('Offline fixture'); } } });
  try {
    await mkdir(first); await mkdir(second);
    await writeFile(join(first, 'fixture-agent'), 'original', { mode: 0o700 }); await writeFile(join(second, 'fixture-agent'), 'replacement', { mode: 0o700 });
    process.env.PATH = first;
    const entry = await registry.add({ id: 'notice-path', name: 'Local', command: 'fixture-agent', args: [], hosts: [] });
    await registry.acceptNotice(entry.id, entry.fingerprint);
    expect(await registry.noticeAccepted(entry.id, entry.fingerprint)).toBe(true);
    process.env.PATH = second;
    expect(await registry.noticeAccepted(entry.id, entry.fingerprint)).toBe(false);
  } finally { if (previousPath === undefined) delete process.env.PATH; else process.env.PATH = previousPath; await rm(directory, { recursive: true, force: true }); }
});
