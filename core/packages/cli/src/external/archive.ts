import { execFile } from "node:child_process";
import { gunzipSync, inflateRawSync, crc32 } from "node:zlib";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
const MAX = 268_435_456;
export function archivePath(raw: string): string {
  const value = raw.replace(/^(\.\/)+/, "").replace(/\/$/, "");
  if (!value || value.length > 4096 || /[\\:\x00-\x1f]/.test(value) || value.startsWith("/") || value.split("/").some(part => !part || part === "." || part === ".." || /[. ]$/.test(part))) throw new Error("Unsafe archive path.");
  return value;
}
interface Entry { path: string; bytes: Buffer; mode: number }
/** Parse before writing: links, devices, duplicate aliases, encryption and unknown tar extensions fail closed. */
export async function unpackArchive(bytes: Buffer, url: string, directory: string, limits: { maxBytes?: number; maxEntries?: number } = {}): Promise<void> {
  const maxBytes = Math.min(MAX, limits.maxBytes ?? MAX), maxEntries = Math.min(30_000, limits.maxEntries ?? 30_000);
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || !Number.isSafeInteger(maxEntries) || maxEntries < 1) throw new Error("Invalid extraction bounds.");
  let entries: Entry[];
  if (/\.zip(?:\?|$)/i.test(url)) entries = zip(bytes, maxBytes, maxEntries);
  else {
    if (/\.(?:tgz|tar\.gz)(?:\?|$)/i.test(url)) bytes = gunzipSync(bytes, { maxOutputLength: MAX });
    else if (/\.(?:tbz2|tar\.bz2)(?:\?|$)/i.test(url)) {
      const child = execFile("/usr/bin/bzip2", ["-dc"], { encoding: "buffer", maxBuffer: MAX });
      const done = new Promise<Buffer>((resolve, reject) => { const chunks: Buffer[] = []; let length = 0; child.stdout!.on("data", (chunk: Buffer) => { length += chunk.length; if (length > MAX) { child.kill(); reject(new Error("Archive exceeds extraction bounds.")); } else chunks.push(chunk); }); child.once("error", reject); child.once("close", code => code === 0 ? resolve(Buffer.concat(chunks)) : reject(new Error("Archive decompression failed."))); });
      child.stdin!.on("error", () => { /* The decoder close/error controls the result, including malformed-input EPIPE. */ });
      child.stdin!.end(bytes); bytes = await done;
    } else if (!/\.tar(?:\?|$)/i.test(url)) throw new Error("Unsupported binary archive; use an explicit local command instead.");
    entries = tar(bytes);
  }
  const paths = new Set<string>(); let total = 0;
  for (const entry of entries) { const folded = entry.path.normalize("NFC").toLowerCase(); total += entry.bytes.length; if (paths.has(folded) || total > maxBytes || paths.size >= maxEntries) throw new Error("Duplicate archive path or extraction bounds exceeded."); paths.add(folded); }
  for (const entry of entries) { const target = join(directory, entry.path); await mkdir(dirname(target), { recursive: true, mode: 0o700 }); await writeFile(target, entry.bytes, { flag: "wx", mode: entry.mode & 0o111 ? 0o700 : 0o600 }); }
}
function tar(bytes: Buffer): Entry[] {
  const result: Entry[] = []; let extended: string | undefined;
  for (let offset = 0; offset + 512 <= bytes.length;) {
    const header = bytes.subarray(offset, offset + 512); if (header.every(byte => byte === 0)) break;
    const text = (start: number, size: number) => header.subarray(start, start + size).toString("utf8").split("\0")[0]!;
    const octal = (start: number, size: number) => { const value = text(start, size).trim(); if (!/^[0-7]+$/.test(value)) throw new Error("Invalid tar numeric field."); return parseInt(value, 8); };
    const checksum = header.reduce((sum, byte, index) => sum + (index >= 148 && index < 156 ? 32 : byte), 0);
    if (octal(148, 8) !== checksum) throw new Error("Invalid tar checksum.");
    const size = octal(124, 12), type = text(156, 1), name = text(0, 100), prefix = text(345, 155);
    const start = offset + 512; if (size > MAX || start + size > bytes.length) throw new Error("Truncated or oversized tar.");
    const body = bytes.subarray(start, start + size); offset = start + Math.ceil(size / 512) * 512;
    if (type === "x") {
      const records = body.toString("utf8"); let cursor = 0;
      while (cursor < records.length) { const space = records.indexOf(" ", cursor), length = Number(records.slice(cursor, space)); if (!Number.isSafeInteger(length) || length <= 0 || cursor + length > records.length) throw new Error("Invalid tar extension."); const pair = records.slice(space + 1, cursor + length - 1), eq = pair.indexOf("="); const key = pair.slice(0, eq); if (key === "path") extended = pair.slice(eq + 1); else if (!["mtime", "atime", "ctime"].includes(key)) throw new Error("Unsupported tar extension."); cursor += length; }
      continue;
    }
    const raw = extended ?? (prefix ? `${prefix}/${name}` : name); extended = undefined;
    if ((raw === "./" || raw === ".") && type === "5") continue;
    const path = archivePath(raw);
    if (type === "5") continue;
    if (type !== "" && type !== "0") throw new Error("Archive links and special files are forbidden.");
    result.push({ path, bytes: body, mode: octal(100, 8) });
  }
  if (!result.length || extended) throw new Error("Empty or invalid tar archive."); return result;
}
function zip(bytes: Buffer, maxBytes: number, maxEntries: number): Entry[] {
  if (bytes.length < 22) throw new Error("Invalid zip archive.");
  let end = bytes.length - 22;
  while (end >= Math.max(0, bytes.length - 65_557) && bytes.readUInt32LE(end) !== 0x06054b50) end--;
  if (end < 0 || end < bytes.length - 65_557 || bytes.readUInt16LE(end + 4) || bytes.readUInt16LE(end + 6)) throw new Error("Invalid zip archive.");
  const count = bytes.readUInt16LE(end + 10); if (count > maxEntries) throw new Error("ZIP entry count exceeds extraction bounds.");
  let total = 0; let offset = bytes.readUInt32LE(end + 16); const result: Entry[] = [];
  for (let index = 0; index < count; index++) {
    if (offset + 46 > end || bytes.readUInt32LE(offset) !== 0x02014b50) throw new Error("Invalid zip directory.");
    const flags = bytes.readUInt16LE(offset + 8), method = bytes.readUInt16LE(offset + 10), checksum = bytes.readUInt32LE(offset + 16), packed = bytes.readUInt32LE(offset + 20), size = bytes.readUInt32LE(offset + 24), nameLength = bytes.readUInt16LE(offset + 28), extra = bytes.readUInt16LE(offset + 30), comment = bytes.readUInt16LE(offset + 32), attributes = bytes.readUInt32LE(offset + 38), local = bytes.readUInt32LE(offset + 42);
    if (flags & 1 || size > MAX || packed > MAX || (attributes >>> 16 & 0xf000) === 0xa000 || local + 30 > bytes.length || bytes.readUInt32LE(local) !== 0x04034b50) throw new Error("Unsupported zip entry.");
    total += size; if (total > maxBytes) throw new Error("ZIP aggregate exceeds extraction bounds.");
    const raw = bytes.subarray(offset + 46, offset + 46 + nameLength).toString("utf8"), path = archivePath(raw);
    const start = local + 30 + bytes.readUInt16LE(local + 26) + bytes.readUInt16LE(local + 28);
    if (start + packed > offset) throw new Error("Invalid zip data bounds.");
    offset += 46 + nameLength + extra + comment;
    if (raw.endsWith("/")) continue;
    const input = bytes.subarray(start, start + packed), output = method === 0 ? input : method === 8 ? inflateRawSync(input, { maxOutputLength: Math.max(1, maxBytes - total + size) }) : undefined;
    if (!output || output.length !== size || crc32(output) !== checksum) throw new Error("Zip entry checksum mismatch.");
    result.push({ path, bytes: output, mode: attributes >>> 16 });
  }
  return result;
}
