import { randomUUID } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, open, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createGunzip } from "node:zlib";
import { archivePath } from "./archive.ts";

export const TAR_FILE_BYTES = 536_870_912;
interface Entry { path: string; start: number; size: number; mode: number }

/** Large tar payloads use bounded disk space. Validate every header before creating payload files. */
export async function unpackTarFile(archive: string, url: string, directory: string, limits: { maxBytes?: number; maxEntries?: number } = {}): Promise<void> {
  const maxBytes = Math.min(TAR_FILE_BYTES, limits.maxBytes ?? TAR_FILE_BYTES), maxEntries = Math.min(30_000, limits.maxEntries ?? 30_000);
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || !Number.isSafeInteger(maxEntries) || maxEntries < 1) throw new Error("Invalid extraction bounds.");
  const gzip = /\.(?:tgz|tar\.gz)(?:\?|$)/i.test(url);
  if (!gzip && !/\.tar(?:\?|$)/i.test(url)) throw new Error("Unsupported streamed archive.");
  const expanded = gzip ? join(dirname(archive), `.expanded-${randomUUID()}.tar`) : archive;
  try {
    if (gzip) {
      let bytes = 0;
      const bounded = new Transform({ transform(chunk: Buffer, _encoding, callback) { bytes += chunk.length; callback(bytes > maxBytes ? new Error("Archive exceeds extraction bounds.") : null, chunk); } });
      await pipeline(createReadStream(archive), createGunzip(), bounded, createWriteStream(expanded, { flags: "wx", mode: 0o600 }));
    }
    const handle = await open(expanded, "r");
    const entries: Entry[] = [], paths = new Set<string>();
    try {
      const info = await handle.stat(); if (!info.isFile() || info.size > maxBytes) throw new Error("Archive exceeds extraction bounds.");
      let offset = 0, extended: string | undefined, total = 0, headers = 0;
      while (offset + 512 <= info.size) {
        const header = Buffer.alloc(512); if ((await handle.read(header, 0, 512, offset)).bytesRead !== 512) throw new Error("Truncated tar header.");
        if (header.every(byte => byte === 0)) break;
        if (++headers > maxEntries) throw new Error("Archive exceeds entry bounds.");
        const text = (start: number, size: number) => header.subarray(start, start + size).toString("utf8").split("\0")[0]!;
        const octal = (start: number, size: number) => { const value = text(start, size).trim(); if (!/^[0-7]+$/.test(value)) throw new Error("Invalid tar numeric field."); return parseInt(value, 8); };
        if (octal(148, 8) !== header.reduce((sum, byte, index) => sum + (index >= 148 && index < 156 ? 32 : byte), 0)) throw new Error("Invalid tar checksum.");
        const size = octal(124, 12), type = text(156, 1), start = offset + 512;
        if (!Number.isSafeInteger(size) || size > maxBytes || start + size > info.size) throw new Error("Truncated or oversized tar.");
        offset = start + Math.ceil(size / 512) * 512;
        if (type === "x") {
          if (size > 65_536) throw new Error("Tar extension exceeds bounds.");
          const records = Buffer.alloc(size); if ((await handle.read(records, 0, size, start)).bytesRead !== size) throw new Error("Truncated tar extension.");
          let cursor = 0;
          while (cursor < records.length) {
            const space = records.indexOf(32, cursor), length = Number(records.subarray(cursor, space).toString("ascii"));
            if (space < cursor || !Number.isSafeInteger(length) || length <= space - cursor + 1 || cursor + length > records.length || records[cursor + length - 1] !== 10) throw new Error("Invalid tar extension.");
            const pair = records.subarray(space + 1, cursor + length - 1).toString("utf8"), eq = pair.indexOf("="), key = pair.slice(0, eq);
            if (eq < 1) throw new Error("Invalid tar extension.");
            if (key === "path") extended = pair.slice(eq + 1); else if (!["mtime", "atime", "ctime"].includes(key)) throw new Error("Unsupported tar extension.");
            cursor += length;
          }
          continue;
        }
        const prefix = text(345, 155), raw = extended ?? (prefix ? `${prefix}/${text(0, 100)}` : text(0, 100)); extended = undefined;
        if ((raw === "./" || raw === ".") && type === "5") continue;
        const path = archivePath(raw); if (type === "5") continue;
        if (type !== "" && type !== "0") throw new Error("Archive links and special files are forbidden.");
        const folded = path.normalize("NFC").toLowerCase(); total += size;
        if (paths.has(folded) || total > maxBytes) throw new Error("Duplicate archive path or extraction bounds exceeded.");
        paths.add(folded); entries.push({ path, start, size, mode: octal(100, 8) & 0o111 ? 0o700 : 0o600 });
      }
      if (!entries.length || extended) throw new Error("Empty or invalid tar archive.");
      for (const entry of entries) {
        const target = join(directory, entry.path); await mkdir(dirname(target), { recursive: true, mode: 0o700 });
        if (!entry.size) await writeFile(target, "", { flag: "wx", mode: entry.mode });
        else await pipeline(createReadStream(expanded, { fd: handle.fd, autoClose: false, start: entry.start, end: entry.start + entry.size - 1 }), createWriteStream(target, { flags: "wx", mode: entry.mode }));
      }
    } finally { await handle.close(); }
  } finally { if (gzip) await rm(expanded, { force: true }); }
}
