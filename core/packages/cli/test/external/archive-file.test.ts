import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { afterEach, expect, it } from 'vitest';
import { unpackTarFile } from '../../src/external/archive-file.ts';

const roots: string[] = [];
afterEach(async () => { for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }); });
function entry(name: string, content = 'ok', type = '0') {
  const body = Buffer.from(content), header = Buffer.alloc(512); header.write(name); header.write('0000700\0', 100); header.write('0000000\0', 108); header.write('0000000\0', 116); header.write(body.length.toString(8).padStart(11, '0') + '\0', 124); header.fill(32, 148, 156); header.write(type, 156); header.write('ustar\0', 257); header.write(header.reduce((sum, byte) => sum + byte, 0).toString(8).padStart(6, '0') + '\0 ', 148);
  return Buffer.concat([header, body, Buffer.alloc((512 - body.length % 512) % 512)]);
}
async function fixture(entries: Buffer[]) {
  const root = await mkdtemp(join(tmpdir(), 'mermaide-tar-file-')); roots.push(root); const output = join(root, 'payload'); await mkdir(output);
  const archive = join(root, 'archive.tar.gz'); await writeFile(archive, gzipSync(Buffer.concat([...entries, Buffer.alloc(1024)])));
  return { root, output, archive };
}
it('streams a gzip tar from a private file and preserves executable bytes', async () => {
  const h = await fixture([entry('bin/agent', 'streamed executable')]);
  await unpackTarFile(h.archive, 'https://fixture/agent.tar.gz', h.output);
  expect(await readFile(join(h.output, 'bin/agent'), 'utf8')).toBe('streamed executable');
  expect((await readdir(h.root)).sort()).toEqual(['archive.tar.gz', 'payload']);
});
it.each(['traversal', 'link', 'duplicate', 'checksum', 'bytes', 'entries'])('rejects %s before writing payload files and removes the expanded temporary file', async mode => {
  const first = entry('safe'), second = entry(mode === 'traversal' ? '../outside' : mode === 'duplicate' ? 'SAFE' : 'other', mode === 'bytes' ? 'x'.repeat(8192) : 'ok', mode === 'link' ? '2' : '0');
  if (mode === 'checksum') second[0] = 0;
  const h = await fixture([first, second]);
  await expect(unpackTarFile(h.archive, 'https://fixture/agent.tar.gz', h.output, mode === 'bytes' ? { maxBytes: 4096 } : mode === 'entries' ? { maxEntries: 1 } : {})).rejects.toThrow();
  expect(await readdir(h.output)).toEqual([]); expect((await readdir(h.root)).sort()).toEqual(['archive.tar.gz', 'payload']);
});
