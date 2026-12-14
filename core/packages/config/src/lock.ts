// lock.json (schemas/v1 lock): content hashes of installed things (task 14.2) and, from task
// 4.2, what Import once copied and what Two-way sync last saw on each side. The Core writes it
// (tool calls can't: it's a protected file, task 3.6); entries it doesn't own are kept as they
// are. Base copies for the three-way diff are stored by hash outside the config folder.
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { writeAtomic } from "./atomic.ts";
import { newerVersionMessage, prepareConfigWrite, versionStatus } from "./migrations/index.ts";
import { schemaIssues } from "./validate.ts";

export { writeAtomic } from "./atomic.ts";

export interface LockEntry {
  readonly id: string;
  readonly kind: "skill" | "pearl" | "package" | "hook" | "agent" | "command" | "steering" | "mcp" | "sync";
  readonly source: string;
  readonly version?: string;
  /** File key → SHA-256 (hex). */
  readonly files: Readonly<Record<string, string>>;
  readonly scannedAt?: string;
  readonly findingsHash?: string;
}

export interface LockFile {
  readonly version: 1;
  readonly items: readonly LockEntry[];
}

export const sha256 = (content: Buffer | string): string => createHash("sha256").update(content).digest("hex");

export class LockError extends Error {}

/** Read a `.mermaide` folder's lock.json. A missing file is empty; one that doesn't match the schema is an error, so it's never overwritten blind. */
export function readLock(mermaideRoot: string): LockFile {
  const file = path.join(mermaideRoot, "lock.json");
  if (!existsSync(file)) return { version: 1, items: [] };
  let data: unknown;
  try {
    data = JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    throw new LockError(`${file} doesn't parse: ${error instanceof Error ? error.message : String(error)}`);
  }
  // A lock.json from a newer Mermaide isn't read as this build's (and writeLockEntries won't replace it).
  const version = versionStatus("lock", data);
  if (version.status === "newer") throw new LockError(`${file} ${newerVersionMessage("lock", version.version)}`);
  const issues = schemaIssues("lock", data);
  if (issues.length > 0) throw new LockError(`${file} doesn't match its schema: ${issues.map((issue) => `${issue.path || "file"} ${issue.message}`).join("; ")}`);
  return data as LockFile;
}

/** Pure lock rendering lets reviewed writes bind the exact future lock before mutating any path. */
export function lockEntriesText(input: { readonly current: LockFile; readonly replaces: (entry: LockEntry) => boolean; readonly entries: readonly LockEntry[] }): string {
  const added = new Set(input.entries.map((entry) => entry.id));
  const kept = input.current.items.filter((entry) => !input.replaces(entry) && !added.has(entry.id));
  const items = [...kept, ...input.entries].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const lock: LockFile = { version: 1, items };
  const issues = schemaIssues("lock", lock);
  if (issues.length > 0) throw new LockError(`the new lock.json would not match its schema: ${issues.map((issue) => `${issue.path} ${issue.message}`).join("; ")}`);
  return `${JSON.stringify(lock, null, 2)}\n`;
}


/**
 * Drop the entries `replaces` picks, add `entries`, and keep the rest. Written sorted by id and
 * checked against the schema first; not written when nothing changed (so a watcher on the folder
 * settles), and not created just to hold nothing.
 */
export function writeLockEntries(input: { readonly mermaideRoot: string; readonly replaces: (entry: LockEntry) => boolean; readonly entries: readonly LockEntry[] }): void {
  const file = path.join(input.mermaideRoot, "lock.json");
  // Older lock files are migrated (with their backup) before they're read; newer ones are refused.
  const writable = prepareConfigWrite({ file, schema: "lock" });
  if (!writable.ok) throw new LockError(writable.message);
  const current = readLock(input.mermaideRoot);
  if (current.items.length === 0 && input.entries.length === 0 && !existsSync(file)) return;
  const text = lockEntriesText({ ...input, current });
  if (existsSync(file) && readFileSync(file, "utf8") === text) return;
  writeAtomic(file, text);
}

/** Content kept by hash, so a conflict can show what both sides had at the last sync. */
export class BaseStore {
  readonly dir: string | undefined;
  constructor(dir: string | undefined) {
    this.dir = dir;
  }
  put(content: Buffer): string {
    const hash = sha256(content);
    if (this.dir) {
      const file = path.join(this.dir, hash);
      if (!existsSync(file)) writeAtomic(file, content);
    }
    return hash;
  }
  get(hash: string | undefined): Buffer | undefined {
    if (!this.dir || !hash || !/^[0-9a-f]{64}$/.test(hash)) return undefined;
    try {
      const content = readFileSync(path.join(this.dir, hash));
      return sha256(content) === hash ? content : undefined;
    } catch {
      return undefined;
    }
  }
}
