// Import once and Two-way sync (design: "Modes", R32.3).
//
// Import once copies the connector's files into `.mermaide/` (converting the ones in another
// format), never overwrites a file that's already there with different content, and records the
// hash of each source and copy in lock.json (`import:<connector>:<path>`).
//
// Two-way sync mirrors the files that have the same format both sides. lock.json records the
// hash each side had at the last sync (`sync:<connector>:<path>`). A side that changed since is
// copied across (a deletion too); when both changed differently it's a conflict, and neither
// side is touched until the user resolves it. The content at the last sync is kept by hash
// (BaseStore), so a conflict has a three-way diff.
import { readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import path from "node:path";
import { threeWayDiff, type ThreeWayDiff } from "./diff3.ts";
import { readLock, sha256, writeAtomic, writeLockEntries, type BaseStore, type LockEntry } from "./lock.ts";
import type { ConfigScope, ConnectorId, MirrorFile, MirrorPlan } from "./model.ts";
import { prepareConfigWrite } from "./migrations/index.ts";
import { fileKind } from "./validate.ts";

const toPosix = (relative: string): string => relative.split(path.sep).join("/");

function readMaybe(file: string): Buffer | undefined {
  try {
    return statSync(file).isFile() ? readFileSync(file) : undefined;
  } catch {
    return undefined;
  }
}

function walk(dir: string, prefix: string): string[] {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const files: string[] = [];
  for (const entry of entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
    if (entry.name.startsWith(".")) continue;
    const relative = `${prefix}/${entry.name}`;
    if (entry.isDirectory()) files.push(...walk(path.join(dir, entry.name), relative));
    else if (entry.isFile()) files.push(relative);
  }
  return files;
}

export interface ImportedFile {
  readonly scope: ConfigScope;
  readonly from: string;
  readonly to: string;
}
export interface ImportResult {
  readonly connector: ConnectorId;
  /** Copied into `.mermaide/`. */
  readonly copied: readonly ImportedFile[];
  /** Already in `.mermaide/` with the same content. */
  readonly unchanged: readonly ImportedFile[];
  /** Not copied: the reason (a different file is already there, or it couldn't be converted). */
  readonly skipped: readonly (ImportedFile & { readonly reason: string })[];
}

const importId = (connector: ConnectorId, relative: string) => `import:${connector}:${relative}`;
const syncPrefix = (connector: ConnectorId) => `sync:${connector}:`;

/** Import once for one scope: copy the plan's files into `mermaideRoot` and record them in its lock.json. */
export function importFiles(input: { readonly connector: ConnectorId; readonly scope: ConfigScope; readonly root: string; readonly mermaideRoot: string; readonly plan: MirrorPlan }): ImportResult {
  const { connector, scope, root, mermaideRoot } = input;
  const copied: ImportedFile[] = [];
  const unchanged: ImportedFile[] = [];
  const skipped: (ImportedFile & { reason: string })[] = [];
  const entries: LockEntry[] = [];
  for (const file of input.plan.files) {
    const to = path.join(mermaideRoot, ...file.mermaide.split("/"));
    const entry = { scope, from: file.tool, to };
    const source = readMaybe(file.tool);
    if (!source) continue;
    let content: Buffer;
    try {
      content = file.convert ? file.convert(source) : source;
    } catch (error) {
      skipped.push({ ...entry, reason: `couldn't be converted: ${error instanceof Error ? error.message : String(error)}` });
      continue;
    }
    const existing = readMaybe(to);
    if (existing && !existing.equals(content)) {
      skipped.push({ ...entry, reason: "a different file is already there in .mermaide" });
      continue;
    }
    if (existing) unchanged.push(entry);
    else {
      writeAtomic(to, content);
      copied.push(entry);
    }
    const toolKey = `${connector}:${toPosix(path.relative(root, file.tool))}`;
    entries.push({ id: importId(connector, file.mermaide), kind: "sync", source: toolKey, files: { [toolKey]: sha256(source), [`mermaide:${file.mermaide}`]: sha256(content) } });
  }
  writeLockEntries({ mermaideRoot, replaces: () => false, entries });
  return { connector, copied, unchanged, skipped };
}

export interface SyncConflict {
  /** `sync:<connector>:<path in .mermaide>`. */
  readonly id: string;
  readonly connector: ConnectorId;
  readonly mermaidePath: string;
  readonly toolPath: string;
  /** The hash both sides had at the last sync; none when they never synced. */
  readonly baseHash?: string;
  /** Why this pair cannot be changed, even by resolving its conflict. */
  readonly readOnly?: string;
  readonly readOnlyFile?: string;
}

export interface SyncOutcome {
  readonly toMermaide: readonly string[];
  readonly toTool: readonly string[];
  readonly deleted: readonly string[];
  readonly conflicts: readonly SyncConflict[];
}

interface Pair {
  readonly relative: string;
  readonly tool: string;
}

/** The synced pairs: the plan's same-format files, new `.mermaide` files the layout has a place for, and pairs the lock remembers (to carry deletions). */
function syncPairs(input: { readonly connector: ConnectorId; readonly root: string; readonly mermaideRoot: string; readonly plan: MirrorPlan; readonly prior: ReadonlyMap<string, LockEntry> }): Pair[] {
  const pairs = new Map<string, string>();
  const oneWay = new Set(input.plan.files.filter((file) => !file.sync).map((file) => file.mermaide));
  for (const file of input.plan.files) if (file.sync) pairs.set(file.mermaide, file.tool);
  for (const entry of input.plan.mermaidePaths) {
    const full = path.join(input.mermaideRoot, ...entry.split("/"));
    let relatives: string[];
    try {
      relatives = statSync(full).isDirectory() ? walk(full, entry) : [entry];
    } catch {
      relatives = [];
    }
    for (const relative of relatives) {
      if (pairs.has(relative) || oneWay.has(relative)) continue;
      const tool = input.plan.toolPathFor(relative);
      if (tool) pairs.set(relative, tool);
    }
  }
  for (const relative of input.prior.keys()) {
    if (pairs.has(relative) || oneWay.has(relative)) continue;
    // The layout decides where a remembered pair lives, never the lock entry: a lock.json from a
    // cloned repository can't point sync at other files.
    const tool = input.plan.toolPathFor(relative);
    if (tool) pairs.set(relative, tool);
  }
  return [...pairs].map(([relative, tool]) => ({ relative, tool })).sort((a, b) => (a.relative < b.relative ? -1 : 1));
}

/** Inspect both endpoints without migrations, so a refusal never changes the other side. */
function syncWriteBlock(relative: string, files: readonly string[]): { file: string; message: string } | undefined {
  const kind = fileKind(relative);
  if (!kind) return undefined;
  for (const file of files) {
    const writable = prepareConfigWrite({ file, schema: kind.schema, inspectOnly: true });
    if (!writable.ok) return { file, message: writable.message };
  }
  return undefined;
}

/** One Two-way sync pass for a connector in the workspace scope. */
export function syncFiles(input: { readonly connector: ConnectorId; readonly root: string; readonly mermaideRoot: string; readonly plan: MirrorPlan; readonly base: BaseStore }): SyncOutcome {
  const { connector, root, mermaideRoot, base } = input;
  const prefix = syncPrefix(connector);
  const prior = new Map(readLock(mermaideRoot).items.filter((entry) => entry.id.startsWith(prefix)).map((entry) => [entry.id.slice(prefix.length), entry] as const));
  const entries: LockEntry[] = [];
  const toMermaide: string[] = [];
  const toTool: string[] = [];
  const deleted: string[] = [];
  const conflicts: SyncConflict[] = [];
  for (const { relative, tool } of syncPairs({ connector, root, mermaideRoot, plan: input.plan, prior })) {
    const mermaideFile = path.join(mermaideRoot, ...relative.split("/"));
    const toolKey = `${connector}:${toPosix(path.relative(root, tool))}`;
    const mermaideKey = `mermaide:${relative}`;
    const ours = readMaybe(mermaideFile);
    const theirs = readMaybe(tool);
    const oursHash = ours ? sha256(ours) : undefined;
    const theirsHash = theirs ? sha256(theirs) : undefined;
    const id = `${prefix}${relative}`;
    const synced = (content: Buffer) => entries.push({ id, kind: "sync", source: toolKey, files: { [toolKey]: base.put(content), [mermaideKey]: sha256(content) } });
    const previous = prior.get(relative);
    const blocked = syncWriteBlock(relative, [mermaideFile, tool]);
    if (blocked) {
      if (previous) entries.push(previous);
      const baseHash = previous?.files[mermaideKey] ?? previous?.files[toolKey];
      conflicts.push({ id, connector, mermaidePath: mermaideFile, toolPath: tool, ...(baseHash ? { baseHash } : {}), readOnly: blocked.message, readOnlyFile: blocked.file });
      continue;
    }
    if (!previous) {
      if (ours && theirs) {
        if (oursHash === theirsHash) synced(ours);
        else conflicts.push({ id, connector, mermaidePath: mermaideFile, toolPath: tool });
      } else if (theirs) {
        writeAtomic(mermaideFile, theirs);
        toMermaide.push(mermaideFile);
        synced(theirs);
      } else if (ours) {
        writeAtomic(tool, ours);
        toTool.push(tool);
        synced(ours);
      }
      continue;
    }
    const oursChanged = oursHash !== previous.files[mermaideKey];
    const theirsChanged = theirsHash !== previous.files[toolKey];
    if (!oursChanged && !theirsChanged) {
      entries.push(previous);
    } else if (oursChanged && !theirsChanged) {
      if (ours) {
        writeAtomic(tool, ours);
        toTool.push(tool);
        synced(ours);
      } else {
        rmSync(tool, { force: true });
        deleted.push(tool);
      }
    } else if (!oursChanged && theirsChanged) {
      if (theirs) {
        writeAtomic(mermaideFile, theirs);
        toMermaide.push(mermaideFile);
        synced(theirs);
      } else {
        rmSync(mermaideFile, { force: true });
        deleted.push(mermaideFile);
      }
    } else if (oursHash === theirsHash) {
      if (ours) synced(ours);
    } else {
      // Both changed: nothing is overwritten, and the old entry stays so the conflict stays.
      entries.push(previous);
      const baseHash = previous.files[mermaideKey] ?? previous.files[toolKey];
      conflicts.push({ id, connector, mermaidePath: mermaideFile, toolPath: tool, ...(baseHash ? { baseHash } : {}) });
    }
  }
  writeLockEntries({ mermaideRoot, replaces: (entry) => entry.id.startsWith(prefix), entries });
  return { toMermaide, toTool, deleted, conflicts };
}

export interface ConflictView {
  readonly id: string;
  readonly connector: ConnectorId;
  readonly mermaidePath: string;
  readonly toolPath: string;
  /** The content at the last sync; null when unknown. */
  readonly base: string | null;
  /** `.mermaide/`'s side; null when it was deleted. */
  readonly ours: string | null;
  /** The tool's side; null when it was deleted. */
  readonly theirs: string | null;
  readonly diff: ThreeWayDiff;
}

export function conflictView(conflict: SyncConflict, base: BaseStore): ConflictView {
  const text = (content: Buffer | undefined) => (content === undefined ? null : content.toString("utf8"));
  const ours = text(readMaybe(conflict.mermaidePath));
  const theirs = text(readMaybe(conflict.toolPath));
  const baseText = text(base.get(conflict.baseHash));
  return { id: conflict.id, connector: conflict.connector, mermaidePath: conflict.mermaidePath, toolPath: conflict.toolPath, base: baseText, ours, theirs, diff: threeWayDiff({ base: baseText, ours: ours ?? "", theirs: theirs ?? "" }) };
}

export type ConflictChoice = { readonly take: "mermaide" } | { readonly take: "tool" } | { readonly take: "merged"; readonly content: string };

/**
 * Resolve a conflict: the chosen content goes to both sides (a deleted side's choice deletes
 * both), and lock.json records it as synced.
 */
export function resolveConflict(input: { readonly conflict: SyncConflict; readonly choice: ConflictChoice; readonly root: string; readonly mermaideRoot: string; readonly base: BaseStore }): void {
  const { conflict, choice, root, mermaideRoot, base } = input;
  const relative = conflict.id.slice(syncPrefix(conflict.connector).length);
  const blocked = syncWriteBlock(relative, [conflict.mermaidePath, conflict.toolPath]);
  if (blocked) throw new Error(blocked.message);
  const content = choice.take === "mermaide" ? readMaybe(conflict.mermaidePath) : choice.take === "tool" ? readMaybe(conflict.toolPath) : Buffer.from(choice.content, "utf8");
  const toolKey = `${conflict.connector}:${toPosix(path.relative(root, conflict.toolPath))}`;
  if (!content) {
    rmSync(conflict.mermaidePath, { force: true });
    rmSync(conflict.toolPath, { force: true });
    writeLockEntries({ mermaideRoot, replaces: (entry) => entry.id === conflict.id, entries: [] });
    return;
  }
  writeAtomic(conflict.mermaidePath, content);
  writeAtomic(conflict.toolPath, content);
  writeLockEntries({ mermaideRoot, replaces: (entry) => entry.id === conflict.id, entries: [{ id: conflict.id, kind: "sync", source: toolKey, files: { [toolKey]: base.put(content), [`mermaide:${relative}`]: sha256(content) } }] });
}

/** The tool files a sync pass mirrors: their items load from `.mermaide/` instead. */
export function syncedToolFiles(plan: MirrorPlan): ReadonlySet<string> {
  return new Set(plan.files.filter((file: MirrorFile) => file.sync).map((file) => file.tool));
}
