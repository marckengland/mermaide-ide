import { lstatSync, opendirSync } from "node:fs";
import { resolve, relative, sep, join } from "node:path";
import { STORAGE_CATEGORIES, type DataRoots, type StorageBucket, type StorageCategory, type StorageEntry, type StorageReport } from "./types.ts";

const ownedDirectories: Readonly<Record<string, StorageCategory>> = {
  workspaces: "sessions", snapshot: "snapshots", "tool-output": "tool_output", graph: "code_graph", docs: "docs_cache", agents: "agents",
};
const under = (parent: string, child: string) => { const path = relative(parent, child); return path === "" || path !== ".." && !path.startsWith(`..${sep}`) && !path.startsWith(sep) && !/^[A-Za-z]:/.test(path); };

/** Category ownership is exact and restricted to the managed data root. */
export function storageCategory(dataDir: string, path: string): StorageCategory | null {
  if (!under(dataDir, path)) return null;
  const parts = relative(dataDir, path).split(sep);
  if (parts.length === 1 && /^(?:telemetry|dogfood)\.db(?:-(?:wal|shm)|\.bak-\d+)?$/.test(parts[0]!)) return "telemetry";
  return Object.hasOwn(ownedDirectories, parts[0]!) ? ownedDirectories[parts[0]!]! : null;
}

/** Measures file metadata only. Directory blocks and shared filesystem extents are not apportioned. */
export async function inspectStorage(roots: DataRoots, options: { readonly maxEntries?: number; readonly maxDepth?: number; readonly omitWorktrees?: boolean } = {}): Promise<StorageReport> {
  const dataDir = resolve(roots.dataDir), configDir = resolve(roots.configDir);
  const maxEntries = options.maxEntries ?? 100_000, maxDepth = options.maxDepth ?? 64;
  if (!Number.isSafeInteger(maxEntries) || maxEntries < 1 || !Number.isSafeInteger(maxDepth) || maxDepth < 1) throw new Error("Invalid inventory bounds");
  type Bucket = { category: StorageCategory | null; status: "ready" | "unavailable"; knownBytes: number; logical: number; files: number; links: number };
  const buckets = new Map<StorageCategory | null, Bucket>([...STORAGE_CATEGORIES, null].map(category => [category, { category, status: "ready", knownBytes: 0, logical: 0, files: 0, links: 0 }]));
  const entries: StorageEntry[] = [], allocated = new Set<string>();
  let complete = true, bounded = false;
  const fail = (category: StorageCategory | null, all = false) => {
    complete = false;
    if (all) for (const bucket of buckets.values()) bucket.status = "unavailable";
    else buckets.get(category)!.status = "unavailable";
  };
  const walk = (path: string, root: "data" | "config", base: string, depth: number): void => {
    if (bounded) return;
    if (path !== base && (root === "config" && path === dataDir || root === "data" && path === configDir)) return;
    const category = storageCategory(dataDir, path), bucket = buckets.get(category)!;
    let stat;
    try { stat = lstatSync(path); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT" || path !== base) fail(category, path === base); return; }
    if (path !== base) {
      if (entries.length >= maxEntries) { bounded = true; complete = false; return; }
      const kind = stat.isSymbolicLink() ? "link" : stat.isDirectory() ? "directory" : stat.isFile() ? "file" : "other";
      entries.push({ root, relativePath: relative(base, path).split(sep).join("/"), category, kind, size: stat.size, dev: stat.dev, ino: stat.ino, nlink: stat.nlink, mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs });
    }
    if (stat.isSymbolicLink()) {
      bucket.links++;
      if (path === base || relative(dataDir, path).split(sep).length === 1 && category !== null) fail(category, path === base);
      return;
    }
    if (stat.isFile()) {
      bucket.files++; bucket.logical += stat.size;
      const identity = `${stat.dev}:${stat.ino}`;
      if (!allocated.has(identity)) {
        allocated.add(identity);
        bucket.knownBytes += process.platform === "win32" ? stat.size : stat.blocks * 512;
      }
      return;
    }
    if (!stat.isDirectory()) { fail(category); return; }
    if (options.omitWorktrees && root === "data" && relative(base, path).normalize("NFC").toLowerCase() === "worktrees") return;
    if (depth > maxDepth) { fail(category); return; }
    let directory;
    try {
      directory = opendirSync(path);
      for (let entry = directory.readSync(); entry !== null; entry = directory.readSync()) {
        walk(join(path, entry.name), root, base, depth + 1);
        if (bounded) break;
      }
    } catch { fail(category, path === base); }
    finally { directory?.closeSync(); }
  };
  walk(dataDir, "data", dataDir, 0);
  if (configDir !== dataDir) walk(configDir, "config", configDir, 0);
  if (bounded) for (const bucket of buckets.values()) bucket.status = "unavailable";
  const summarize = (bucket: Bucket): StorageBucket => ({ category: bucket.category, status: bucket.status, knownBytes: bucket.knownBytes, bytes: bucket.status === "ready" ? bucket.knownBytes : null, logicalBytes: bucket.status === "ready" ? bucket.logical : null, files: bucket.files, links: bucket.links });
  return {
    categories: STORAGE_CATEGORIES.map(category => ({ ...summarize(buckets.get(category)!), category })), other: summarize(buckets.get(null)!), entries, complete,
    totalBytes: complete ? [...buckets.values()].reduce((sum, bucket) => sum + bucket.knownBytes, 0) : null,
    totalLogicalBytes: complete ? [...buckets.values()].reduce((sum, bucket) => sum + bucket.logical, 0) : null,
    allocation: process.platform === "win32" ? "logical-estimate" : "allocated-files",
  };
}
