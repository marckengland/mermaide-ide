import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { crc32, deflateRawSync } from 'node:zlib';
import { expect, it } from 'vitest';
import { unpackArchive } from '../../src/external/archive.ts';
function zip(invalidSecond = false): Buffer {
  const local: Buffer[] = [], central: Buffer[] = []; let offset = 0;
  for (let index = 0; index < 2; index++) {
    const name = Buffer.from(`${index}.txt`), raw = Buffer.alloc(800, index + 65), compressed = invalidSecond && index === 1 ? Buffer.from([255]) : deflateRawSync(raw);
    const head = Buffer.alloc(30); head.writeUInt32LE(0x04034b50); head.writeUInt16LE(20, 4); head.writeUInt16LE(8, 8); head.writeUInt32LE(crc32(raw), 14); head.writeUInt32LE(compressed.length, 18); head.writeUInt32LE(raw.length, 22); head.writeUInt16LE(name.length, 26);
    const record = Buffer.alloc(46); record.writeUInt32LE(0x02014b50); record.writeUInt16LE(20, 4); record.writeUInt16LE(20, 6); record.writeUInt16LE(8, 10); record.writeUInt32LE(crc32(raw), 16); record.writeUInt32LE(compressed.length, 20); record.writeUInt32LE(raw.length, 24); record.writeUInt16LE(name.length, 28); record.writeUInt32LE((0o100700 << 16) >>> 0, 38); record.writeUInt32LE(offset, 42);
    const data = Buffer.concat([head, name, compressed]); local.push(data); central.push(record, name); offset += data.length;
  }
  const directory = Buffer.concat(central), end = Buffer.alloc(22); end.writeUInt32LE(0x06054b50); end.writeUInt16LE(2, 8); end.writeUInt16LE(2, 10); end.writeUInt32LE(directory.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...local, directory, end]);
}
it('rejects a ZIP aggregate overflow before decoding an invalid excess entry and writes no files', async () => {
  const root = await mkdtemp(join(tmpdir(), 'mermaide-zip-budget-'));
  try { await expect(unpackArchive(zip(true), 'https://fixture/agent.zip', root, { maxBytes: 1024 })).rejects.toThrow(/bounds/); expect(await readdir(root)).toEqual([]); }
  finally { await rm(root, { recursive: true, force: true }); }
});
it('rejects excessive ZIP entry counts before extraction and accepts a bounded valid archive', async () => {
  const root = await mkdtemp(join(tmpdir(), 'mermaide-zip-count-'));
  try { await expect(unpackArchive(zip(), 'https://fixture/agent.zip', root, { maxEntries: 1 })).rejects.toThrow(/bounds/); expect(await readdir(root)).toEqual([]); await unpackArchive(zip(), 'https://fixture/agent.zip', root, { maxBytes: 2048 }); expect((await readdir(root)).sort()).toEqual(['0.txt', '1.txt']); }
  finally { await rm(root, { recursive: true, force: true }); }
});
