import { mkdtemp, readFile, rm, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { afterEach, expect, it } from 'vitest';
import { ExternalInstaller } from '../../src/external/install.ts';
import { fingerprint, type ExternalEntry } from '../../src/external/registry.ts';
const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map(path => rm(path, { recursive: true, force: true }))); });
async function setup() {
  const directory = await mkdtemp(join(tmpdir(), 'mermaide-agent-install-')); roots.push(directory);
  const calls: unknown[] = [];
  const installer = new ExternalInstaller({ directory, network: { fetch: async () => new Response('binary-data') }, run: async request => {
    calls.push(request);
    const root = join(request.cwd, 'node_modules', 'fake'); await mkdir(root, { recursive: true });
    await writeFile(join(root, 'package.json'), JSON.stringify({ bin: { fake: 'cli.js' } })); await writeFile(join(root, 'cli.js'), '#!/usr/bin/env node\n');
  } });
  const raw = { id: 'fake', name: 'Fake', version: '1.0.0', distribution: { npx: { package: 'fake@1.0.0' } }, hosts: [], source: 'curated' as const };
  const entry: ExternalEntry = { ...raw, fingerprint: fingerprint(raw) };
  return { directory, installer, entry, calls };
}
it('installs a pinned package without lifecycle scripts, persists exact identity and detects executable tampering', async () => {
  const h = await setup(); const receipt = await h.installer.install(h.entry);
  expect(h.calls).toHaveLength(1); expect(h.calls[0]).toMatchObject({ command: 'npm', args: expect.arrayContaining(['--ignore-scripts', 'fake@1.0.0']) });
  expect(await readFile(receipt.command, 'utf8')).toContain('/usr/bin/env node');
  expect(await h.installer.get('fake')).toMatchObject({ fingerprint: h.entry.fingerprint });
  await writeFile(receipt.command, 'changed');
  await expect(h.installer.get('fake')).rejects.toThrow(/changed/);
});
it('checks declared archive digests before unpacking and leaves no install on failure', async () => {
  const h = await setup();
  const entry: ExternalEntry = { id: 'binary', name: 'Binary', version: '1', hosts: [], source: 'curated', fingerprint: 'a'.repeat(64), distribution: { binary: { 'darwin-aarch64': { archive: 'https://downloads.example/agent', sha256: createHash('sha256').update('different').digest('hex'), cmd: './agent' } } } };
  await expect(h.installer.install(entry, 'darwin-aarch64')).rejects.toThrow(/checksum/);
  expect(await h.installer.get('binary')).toBeUndefined();
});
it('rejects unpinned or executable package specifications before launching a package manager', async () => {
  const h = await setup();
  await expect(h.installer.install({ ...h.entry, distribution: { npx: { package: 'https://attacker.example/payload' } } })).rejects.toThrow(/pinned/);
  expect(h.calls).toHaveLength(0);
});
it('keeps uv environments at their final private path and activates them only after a successful install', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'mermaide-agent-uv-')); roots.push(directory);
  const installer = new ExternalInstaller({ directory, network: { fetch: async () => { throw new Error('no direct downloads'); } }, run: async request => {
    expect(request.command).toBe('uv'); expect(request.args).toContain('fake==1.0.0'); expect(request.env.UV_PYTHON_DOWNLOADS).toBe('never');
    await mkdir(join(request.cwd, 'bin'), { recursive: true }); await writeFile(join(request.cwd, 'bin', 'fake'), '#!/usr/bin/python3\n');
  } });
  const raw = { id: 'uv-agent', name: 'UV Agent', version: '1.0.0', distribution: { uvx: { package: 'fake==1.0.0', args: ['--acp'] } }, hosts: [], source: 'curated' as const };
  const receipt = await installer.install({ ...raw, fingerprint: fingerprint(raw) });
  expect(receipt.command).not.toContain('.stage-'); expect(receipt.args).toEqual(['--acp']); expect((await installer.get(raw.id))?.command).toBe(receipt.command);
});
it('verifies and activates a raw binary without running it, and refuses an identity replacement', async () => {
  const h = await setup(), distribution = { binary: { 'darwin-aarch64': { archive: 'https://downloads.example/agent', sha256: createHash('sha256').update('binary-data').digest('hex'), cmd: './agent' } } };
  const entry: ExternalEntry = { id: 'binary-ok', name: 'Binary', version: '1', hosts: [], source: 'curated', fingerprint: 'b'.repeat(64), distribution };
  const receipt = await h.installer.install(entry, 'darwin-aarch64'); expect(receipt.checksumVerified).toBe(true); expect(await readFile(receipt.command, 'utf8')).toBe('binary-data');
  await expect(h.installer.install({ ...entry, fingerprint: 'c'.repeat(64) }, 'darwin-aarch64')).rejects.toThrow(/replaced/);
});
it('serializes independent installers before an inactive Python directory can be replaced', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'mermaide-agent-install-lock-')); roots.push(directory);
  let enter!: () => void, finish!: () => void;
  const entered = new Promise<void>(resolve => { enter = resolve; }), gate = new Promise<void>(resolve => { finish = resolve; });
  const network = { fetch: async () => new Response('unused') };
  const first = new ExternalInstaller({ directory, network, run: async request => { enter(); await gate; await mkdir(join(request.cwd, 'bin'), { recursive: true }); await writeFile(join(request.cwd, 'bin', 'fake'), '#!/usr/bin/python3\n'); } });
  const second = new ExternalInstaller({ directory, network, run: async request => { const target = join(request.cwd, 'node_modules', 'fake'); await mkdir(target, { recursive: true }); await writeFile(join(target, 'package.json'), JSON.stringify({ bin: 'cli.js' })); await writeFile(join(target, 'cli.js'), '#!/usr/bin/env node\n'); } });
  const common = { id: 'collision', name: 'Collision', version: '1.0.0', hosts: [], source: 'curated' as const };
  const installed = first.install({ ...common, fingerprint: 'd'.repeat(64), distribution: { uvx: { package: 'fake==1.0.0' } } });
  try {
    await entered;
    await expect(second.install({ ...common, fingerprint: 'e'.repeat(64), distribution: { npx: { package: 'fake@1.0.0' } } })).rejects.toThrow(/already.*install|busy/i);
  } finally { finish(); await installed; }
  expect((await second.get(common.id))?.fingerprint).toBe('d'.repeat(64));
});
it('admits the standard uv Python interpreter link while still sealing its target identity', async () => {
  const { symlink, chmod } = await import('node:fs/promises');
  const directory = await mkdtemp(join(tmpdir(), 'mermaide-agent-python-link-')); roots.push(directory);
  const installer = new ExternalInstaller({ directory, network: { fetch: async () => { throw new Error('offline'); } }, run: async request => {
    const bin = join(request.cwd, 'tools', 'fake', 'bin'); await mkdir(bin, { recursive: true }); await mkdir(join(request.cwd, 'bin'));
    await symlink('/usr/bin/python3', join(bin, 'python'));
    await writeFile(join(bin, 'fake'), '#!/usr/bin/python3\n'); await chmod(join(bin, 'fake'), 0o700);
    await symlink(join(bin, 'fake'), join(request.cwd, 'bin', 'fake'));
  } });
  const entry: ExternalEntry = { id: 'python', name: 'Python', version: '1.0.0', source: 'curated', fingerprint: 'f'.repeat(64), hosts: [], distribution: { uvx: { package: 'fake==1.0.0' } } };
  const receipt = await installer.install(entry); expect((await installer.get('python'))?.command).toBe(receipt.command);
});
