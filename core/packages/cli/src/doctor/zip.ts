// Written for Mermaide from PKWARE APPNOTE 6.3.10, sections 4.3.7, 4.3.12, 4.3.16.
// https://pkware.cachefly.net/webdocs/casestudies/APPNOTE.TXT
// A bounded method-0 ZIP writer, not a general archive library or extractor.
import { crc32 } from "node:zlib";
import { SupportFile } from "@mermaide/protocol";

export function supportZip(files: readonly SupportFile[]): Buffer {
  if (files.length < 1 || files.length > 9) throw new Error("Invalid support file count.");
  const local: Buffer[] = [], central: Buffer[] = [], names = new Set<string>(); let offset = 0, total = 0;
  for (const raw of files) {
    const file = SupportFile.parse(raw), name = Buffer.from(file.name, "ascii"), bytes = Buffer.from(file.contents, "utf8");
    if (names.has(file.name) || (total += bytes.length) > 1024 * 1024) throw new Error("Duplicate support member or support size limit exceeded.");
    names.add(file.name);
    const checksum = crc32(bytes), header = Buffer.alloc(30), entry = Buffer.alloc(46);
    header.writeUInt32LE(0x04034b50); header.writeUInt16LE(20, 4); header.writeUInt16LE(33, 12);
    header.writeUInt32LE(checksum, 14); header.writeUInt32LE(bytes.length, 18); header.writeUInt32LE(bytes.length, 22); header.writeUInt16LE(name.length, 26);
    entry.writeUInt32LE(0x02014b50); entry.writeUInt16LE(0x0314, 4); entry.writeUInt16LE(20, 6); entry.writeUInt16LE(33, 14);
    entry.writeUInt32LE(checksum, 16); entry.writeUInt32LE(bytes.length, 20); entry.writeUInt32LE(bytes.length, 24); entry.writeUInt16LE(name.length, 28);
    entry.writeUInt32LE((0o100600 << 16) >>> 0, 38); entry.writeUInt32LE(offset, 42);
    local.push(header, name, bytes); central.push(entry, name); offset += header.length + name.length + bytes.length;
  }
  const directory = Buffer.concat(central), end = Buffer.alloc(22); end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(files.length, 8); end.writeUInt16LE(files.length, 10); end.writeUInt32LE(directory.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...local, directory, end]);
}
