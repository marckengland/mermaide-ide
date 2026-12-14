import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { unpackArchive } from '../../src/external/archive.ts';
const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map(path => rm(path, { force: true, recursive: true }))); });
function tar(name: string, type = '0') {
  const head = Buffer.alloc(512); head.write(name); head.write('0000700\0', 100); head.write('0000000\0', 108); head.write('0000000\0', 116); head.write('00000000002\0', 124); head.fill(32, 148, 156); head.write(type, 156); head.write('ustar\0', 257);
  head.write(head.reduce((a, b) => a + b, 0).toString(8).padStart(6, '0') + '\0 ', 148);
  return Buffer.concat([head, Buffer.from('ok'), Buffer.alloc(510), Buffer.alloc(1024)]);
}
it('extracts a regular executable, refuses traversal and links before writing, and validates tar checksums', async () => {
  const root = await mkdtemp(join(tmpdir(), 'mermaide-agent-archive-')); roots.push(root);
  await unpackArchive(tar('./agent'), 'https://fixture/agent.tar', root); expect(await readFile(join(root, 'agent'), 'utf8')).toBe('ok');
  for (const [name, type] of [['../outside', '0'], ['/absolute', '0'], ['link', '2'], ['hardlink', '1'], ['pipe', '6']]) await expect(unpackArchive(tar(name!, type!), 'https://fixture/agent.tar', root)).rejects.toThrow();
  const bad = tar('other'); bad[0] = 0; await expect(unpackArchive(bad, 'https://fixture/agent.tar', root)).rejects.toThrow(/checksum/);
});
