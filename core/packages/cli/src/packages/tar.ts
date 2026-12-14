import { packagePath } from "./manifest.ts";
export const MAX_PACKAGE_BYTES = 32 * 1024 * 1024, MAX_EXPANDED_BYTES = 64 * 1024 * 1024, MAX_FILE_BYTES = 8 * 1024 * 1024, MAX_FILES = 1000;
export interface PackageFile { path: string; bytes: Buffer; executable: boolean }
function pathConflict(names: Set<string>, path: string): boolean { const parts=path.split("/");return names.has(path)||parts.slice(0,-1).some((_,index)=>names.has(parts.slice(0,index+1).join("/")))||[...names].some(name=>name.startsWith(path+"/")); }
function header(path: string, size: number, executable: boolean): Buffer {
  packagePath(path); const bytes = Buffer.from(path), result = Buffer.alloc(512); let name = path, prefix = "";
  if (bytes.length > 100) { const cuts = [...path.matchAll(/\//g)].map(match => match.index!); const cut = cuts.reverse().find(cut => Buffer.byteLength(path.slice(0, cut)) <= 155 && Buffer.byteLength(path.slice(cut + 1)) <= 100); if (cut === undefined) throw Error("Package path exceeds USTAR bounds."); prefix = path.slice(0, cut); name = path.slice(cut + 1); }
  const number = (offset: number, width: number, value: number) => { const text = value.toString(8); if (text.length >= width) throw Error("Tar numeric limit exceeded."); result.write(text.padStart(width - 1, "0") + "\0", offset, width, "ascii"); };
  result.write(name, 0, 100, "utf8"); if (prefix) result.write(prefix, 345, 155, "utf8"); number(100, 8, executable ? 0o755 : 0o644); number(108, 8, 0); number(116, 8, 0); number(124, 12, size); number(136, 12, 0); result.fill(32, 148, 156); result[156] = 48; result.write("ustar\0", 257, 6, "ascii"); result.write("00", 263, 2, "ascii"); const sum = result.reduce((sum, byte) => sum + byte, 0); result.write(sum.toString(8).padStart(6, "0") + "\0 ", 148, 8, "ascii"); return result;
}
export function writeTar(files: readonly PackageFile[]): Buffer {
  if (!files.length || files.length > MAX_FILES + 2) throw Error("Package entry bound exceeded."); const parts: Buffer[] = [], names = new Set<string>(); let total = 1024;
  for (const file of [...files].sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0)) { const folded = file.path.normalize("NFC").toLowerCase(); if (pathConflict(names,folded) || file.bytes.length > MAX_FILE_BYTES) throw Error("Duplicate package path or file limit exceeded."); names.add(folded); const padding = Buffer.alloc((512 - file.bytes.length % 512) % 512); total += 512 + file.bytes.length + padding.length; if (total > MAX_EXPANDED_BYTES) throw Error("Expanded package bound exceeded."); parts.push(header(file.path, file.bytes.length, file.executable), file.bytes, padding); }
  return Buffer.concat([...parts, Buffer.alloc(1024)]);
}
export function readTar(bytes: Buffer): PackageFile[] {
  if (bytes.length > MAX_EXPANDED_BYTES || bytes.length % 512) throw Error("Invalid or oversized package tar."); const files: PackageFile[] = [], names = new Set<string>(); let offset = 0;
  while (offset + 512 <= bytes.length && !bytes.subarray(offset, offset + 512).every(byte => byte === 0)) {
    if (files.length >= MAX_FILES + 2) throw Error("Package entry bound exceeded."); const raw = bytes.subarray(offset, offset + 512), text = (start: number, count: number) => new TextDecoder("utf-8", { fatal: true }).decode(raw.subarray(start, start + count)).split("\0")[0]!;
    const numeric = text(124, 12); if (!/^[0-7]+$/.test(numeric)) throw Error("Invalid tar size."); const size = parseInt(numeric, 8), path = (text(345, 155) ? text(345, 155) + "/" : "") + text(0, 100), mode = text(100, 8), executable = mode === "0000755";
    if (size > MAX_FILE_BYTES || !raw.equals(header(path, size, executable)) || pathConflict(names,path.toLowerCase())) throw Error("Unsupported, duplicate or invalid package tar header."); names.add(path.toLowerCase()); const start = offset + 512, end = start + size; offset = start + Math.ceil(size / 512) * 512; if (offset > bytes.length || !bytes.subarray(end, offset).every(byte => byte === 0)) throw Error("Truncated tar or nonzero padding."); files.push({ path, bytes: bytes.subarray(start, end), executable });
  }
  if (!files.length || offset + 1024 !== bytes.length || !bytes.subarray(offset).every(byte => byte === 0)) throw Error("Invalid package trailer or trailing members."); return files;
}
