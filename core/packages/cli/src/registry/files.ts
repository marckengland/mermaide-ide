import { constants, closeSync, fstatSync, existsSync, lstatSync, mkdirSync, openSync, readSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";
import { packagePath } from "../packages/manifest.ts";
import { canonical, sha256 } from "../packages/signatures.ts";
import { inspectRegistrySnapshot, verifyRegistryArchive, verifyRegistrySnapshot, type RegistrySnapshot } from "./feed.ts";
import type { Settings } from "./schema.ts";
import { MAX_METADATA_BYTES, MAX_ARCHIVE_BYTES, validateDeploymentBounds } from "./limits.ts";

export function readRegistryFile(root: string, name: string, max = 1_048_576): Buffer {
  packagePath(name); const base = realpathSync(root); let current = base;
  const parts = name.split("/");
  for (const part of parts.slice(0, -1)) { current = join(current, part); const info = lstatSync(current); if (!info.isDirectory() || info.isSymbolicLink()) throw Error("Registry input ancestors must be regular directories."); }
  const target = join(base, name), fd = openSync(target, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const before = fstatSync(fd); if (!before.isFile() || before.size > max || realpathSync(target) !== target) throw Error("Invalid or oversized registry input.");
    const bytes = Buffer.alloc(before.size + 1); let offset = 0, count = 0;
    do { count = readSync(fd, bytes, offset, bytes.length - offset, offset); offset += count; } while (count && offset < bytes.length);
    const after = fstatSync(fd), path = lstatSync(target);
    if (offset !== before.size || after.size !== before.size || after.mtimeMs !== before.mtimeMs || after.ctimeMs !== before.ctimeMs || path.ino !== before.ino || path.dev !== before.dev || path.isSymbolicLink() || realpathSync(target) !== target) throw Error("Registry input changed during inspection.");
    return bytes.subarray(0, offset);
  } finally { closeSync(fd); }
}
export const readRegistryJson = (root: string, name: string, max = 1_048_576) => JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(readRegistryFile(root, name, max))) as unknown;
export function registryFiles(root: string, directory: string): string[] {
  packagePath(directory); const base = realpathSync(root), result: string[] = [];
  const walk = (name: string, depth: number) => {
    if (depth > 8 || result.length > 3000) throw Error("Registry input tree exceeds its inspection bounds.");
    const path = join(base, name), info = lstatSync(path); if (!info.isDirectory() || info.isSymbolicLink()) throw Error("Registry input must not contain symlinks.");
    for (const item of readdirSync(path, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const child = name + "/" + item.name; packagePath(child);
      if (item.isSymbolicLink()) throw Error("Registry input must not contain symlinks.");
      if (item.isDirectory()) walk(child, depth + 1); else if (item.isFile()) result.push(child); else throw Error("Registry input contains an unsupported file.");
    }
  };
  if (existsSync(join(base, directory))) walk(directory, 0); return result;
}
export function readSite(directory: string, settings: Settings, requireComplete = true) {
  const snapshot = { index: readRegistryJson(directory, "index.json", MAX_METADATA_BYTES), revocations: readRegistryJson(directory, "revocations.json", MAX_METADATA_BYTES) } as RegistrySnapshot;
  const inspected = inspectRegistrySnapshot(snapshot, settings);
  if (requireComplete && readRegistryFile(directory, ".complete", 64).toString() !== sha256(canonical(snapshot))) throw Error("Registry deployment is incomplete.");
  const archives = new Map<string, Buffer>(); let size = 0;
  for (const entry of inspected.index.packages) {
    const bytes = readRegistryFile(directory, entry.path, 32 * 1024 * 1024); size += bytes.length;
    if (size > MAX_ARCHIVE_BYTES) throw Error("Registry deployment exceeds its archive byte bound.");
    verifyRegistryArchive(bytes, entry, settings); archives.set(entry.path, bytes);
  }
  return { snapshot, ...inspected, archives };
}
/** Creates one new deployment directory. Existing outputs are never replaced. */
export function writeSite(output: string, source: string, snapshot: RegistrySnapshot, archives: ReadonlyMap<string, Buffer>, input: { settings: Settings; now: Date }) {
  const requested = resolve(output), parent = realpathSync(dirname(requested)), target = join(parent, basename(requested)), root = realpathSync(source);
  if (target === root || target.startsWith(root + sep) || root.startsWith(target + sep)) throw Error("Registry output must be outside the source tree with canonical parents.");
  validateDeploymentBounds(snapshot, archives);
  mkdirSync(target, { mode: 0o700 }); const owned = lstatSync(target);
  try {
    mkdirSync(join(target, "packages"));
    for (const [path, bytes] of archives) { if (!/^packages\/[a-f0-9]{64}\.mpkg$/.test(path) || sha256(bytes) !== path.slice(9, -5)) throw Error("Invalid immutable package output."); writeFileSync(join(target, path), bytes, { flag: "wx" }); }
    writeFileSync(join(target, "index.json"), canonical(snapshot.index), { flag: "wx" });
    writeFileSync(join(target, "revocations.json"), canonical(snapshot.revocations), { flag: "wx" });
    const pending = readSite(target, input.settings, false);
    const verified = verifyRegistrySnapshot(pending.snapshot, { settings: input.settings, now: input.now, minimumSequence: pending.index.sequence });
    writeFileSync(join(target, ".complete"), sha256(canonical({ index: snapshot.index, revocations: snapshot.revocations })), { flag: "wx" });
    return verified;
  } catch (error) { const current = lstatSync(target); if (!current.isSymbolicLink() && current.ino === owned.ino && current.dev === owned.dev) rmSync(target, { recursive: true }); throw error; }
}
