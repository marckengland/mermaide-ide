import { constants, chmodSync, closeSync, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, unlinkSync } from "node:fs";
import path from "node:path";
import { canonicalPath, relativeInside } from "@mermaide/policy";
import { sha256, type BaseStore } from "./lock.ts";
import { writeAtomic } from "./atomic.ts";
import { replaceWindowsPrivateFile, replaceWindowsReviewedFile, windowsPrivacy } from "../../storage/src/windows-privacy.ts";
import { fileKind } from "./validate.ts";

export interface FrozenFile { readonly sha256: string; readonly mode: number }
export interface FrozenFiles { readonly root: string; readonly exists: boolean; readonly files: Readonly<Record<string, FrozenFile>> }
/** Read the same permission identity for a Pearl source and its installed snapshot. */
export function reviewedFileMode(fd: number, mode: number): number {
  return process.platform === "win32" ? windowsPrivacy().reviewedMode(fd) : mode & 0o777;
}
export const fingerprint = (value: unknown): string => sha256(Buffer.from(JSON.stringify(value)));
export const validRelative = (file: string): boolean => file.length > 0 && file.length <= 4096 && !file.includes("\\") && !file.includes("\0") && !file.includes(":") && !file.startsWith("/") && file.split("/").every((part) => part !== "" && part !== "." && part !== "..");
export function privateWrite(file: string, content: string): void {
  if (process.platform === "win32") { replaceWindowsPrivateFile(file, content); return; }
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  writeAtomic(file, content); chmodSync(file, 0o600);
}
export function contained(roots: readonly string[], file: string): boolean { return roots.some((root) => relativeInside(root, file) !== undefined); }

/** Schema paths are relative to the configuration root, not absolute host paths. */
export function configFileKind(file: string): ReturnType<typeof fileKind> {
  const parts = file.split(path.sep);
  for (const length of [1, 2, 3, 4]) { const kind = fileKind(parts.slice(-length).join("/")); if (kind) return kind; }
  return undefined;
}
export function snapshotFiles(input: { root: string; paths?: readonly string[]; roots: readonly string[]; base: BaseStore; readAccess?: (file: string) => { allowed: boolean } }): FrozenFiles {
  const root = canonicalPath(input.root);
  if (!contained(input.roots, root)) throw new Error("Configuration path leaves its admitted roots.");
  const files: Record<string, FrozenFile> = {};
  let bytes = 0;
  const inspect = (relative: string) => {
    if (!validRelative(relative)) throw new Error("Invalid configuration file path.");
    const file = path.join(root, relative);
    if (!contained(input.roots, file) || input.readAccess?.(file).allowed === false) throw new Error("Configuration source is excluded by its read policy.");
    if (!existsSync(file)) return;
    const stat = lstatSync(file);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 1_048_576 || Object.keys(files).length >= 500 || bytes + stat.size > 10_485_760) throw new Error("Configuration source is not a bounded regular file.");
    let descriptor: number | undefined;
    try {
      descriptor = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      const before = fstatSync(descriptor);
      const mode = reviewedFileMode(descriptor, before.mode);
      if (!before.isFile() || before.size !== stat.size || before.size > 1_048_576) throw new Error("Configuration source changed during inspection.");
      const buffer = Buffer.alloc(stat.size + 1); let length = 0;
      while (length < buffer.length) { const size = readSync(descriptor, buffer, length, buffer.length - length, null); if (size === 0) break; length += size; }
      const content = buffer.subarray(0, length);
      const after = fstatSync(descriptor);
      if (before.mode !== stat.mode || mode !== reviewedFileMode(descriptor, after.mode)) throw new Error("Configuration permissions changed during inspection.");
      if (before.dev !== stat.dev || before.ino !== stat.ino || before.size !== stat.size || content.length !== stat.size || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs || !contained(input.roots, file)) throw new Error("Configuration source changed during inspection.");
      bytes += content.length;
      const hash = input.base.put(content);
      if (input.base.dir) chmodSync(path.join(input.base.dir, hash), 0o600);
      Object.defineProperty(files, relative, { value: { sha256: hash, mode }, enumerable: true, writable: true, configurable: true });
    } finally { if (descriptor !== undefined) closeSync(descriptor); }
  };
  const walk = (directory: string, prefix: string) => {
    if (!contained(input.roots, directory) || lstatSync(directory).isSymbolicLink()) throw new Error("Configuration directories cannot escape through symlinks.");
    for (const entry of readdirSync(directory, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.name === ".git") continue;
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(path.join(directory, entry.name), relative);
      else inspect(relative);
    }
  };
  if (input.paths) for (const file of [...new Set(input.paths)].sort()) inspect(file);
  else if (existsSync(root)) { if (!lstatSync(root).isDirectory() || lstatSync(root).isSymbolicLink()) throw new Error("Configuration root is not an owned directory."); walk(root, ""); }
  return { root, exists: existsSync(root), files };
}
export function frozenBytes(snapshot: FrozenFiles, base: BaseStore): Record<string, Buffer> {
  return Object.fromEntries(Object.entries(snapshot.files).map(([file, identity]) => { const content = base.get(identity.sha256); if (!content) throw new Error("Approved restore content is unavailable or has changed."); return [file, content]; }));
}
/** Writes only explicit snapshot paths. Unlisted siblings are never read or copied. */
export function restoreFiles(input: { before: FrozenFiles; after: FrozenFiles; base: BaseStore; roots: readonly string[]; write?: (file: string, content: Buffer) => void }): void {
  const contents = frozenBytes(input.after, input.base);
  for (const file of Object.keys(input.before.files)) if (!Object.hasOwn(input.after.files, file)) {
    const absolute = path.join(input.before.root, file);
    if (!contained(input.roots, absolute) || !validRelative(file)) throw new Error("Restore path leaves its admitted roots.");
    if (existsSync(absolute)) unlinkSync(absolute);
  }
  for (const [file, content] of Object.entries(contents)) {
    const absolute = path.join(input.after.root, file);
    if (!contained(input.roots, absolute) || !validRelative(file)) throw new Error("Restore path leaves its admitted roots.");
    const current = existsSync(absolute) && lstatSync(absolute).isFile() && !lstatSync(absolute).isSymbolicLink() ? readFileSync(absolute) : null;
    const target = input.after.files[file]!, changed = current === null || sha256(current) !== target.sha256;
    if (process.platform === "win32" && target.mode !== 0o666 && target.mode !== 0o444) {
      if (!changed && input.before.files[file]?.mode === target.mode) continue;
      if (changed && input.write) input.write(absolute, content);
      else replaceWindowsReviewedFile(absolute, content, target.mode);
    } else if (process.platform === "win32" && input.before.files[file] && (input.before.files[file]!.mode & 0o077) === 0) {
      // Undo a managed ACL even when installation changed only the mode.
      // Refuse to restore through an unsafe inherited ACL.
      replaceWindowsPrivateFile(absolute, content);
      chmodSync(absolute, target.mode);
    } else {
      if (changed) (input.write ?? writeAtomic)(absolute, content);
      chmodSync(absolute, target.mode);
    }
  }
}
