import { chmodSync, closeSync, constants, copyFileSync, existsSync, fstatSync, fsyncSync, ftruncateSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, realpathSync, renameSync, rmdirSync, unlinkSync, writeFileSync, writeSync } from "node:fs";
import { createHash, randomBytes } from "node:crypto";
import { basename, dirname, join, resolve } from "node:path";
import { z } from "zod";
import { ArchiveRecord } from "./archive-format.ts";
import type { DataRoots } from "./types.ts";
import { verifyExistingWindowsPrivateFile, verifyWindowsPrivatePath, windowsPrivacy } from "../windows-privacy.ts";

const digest = z.string().regex(/^[0-9a-f]{64}$/), root = z.enum(["data", "config"]);
const image = z.object({ sha256: digest, size: z.number().int().nonnegative().safe(), mode: z.number().int().min(0).max(0o777) }).strict();
const item = z.object({ number: z.number().int().nonnegative(), root, path: z.string().min(1).max(4096), before: image.nullable(), after: image.nullable(), parents: z.array(z.string()).max(64) }).strict();
const event = z.discriminatedUnion("type", [
  z.object({ type: z.literal("start"), version: z.literal(1), id: z.string().regex(/^[0-9a-f]{32}$/), rootsHash: digest }).strict(),
  z.object({ type: z.literal("prepare"), item }).strict(),
  z.object({ type: z.literal("installed"), number: z.number().int().nonnegative() }).strict(),
  z.object({ type: z.enum(["complete", "rollback", "begin-undo", "undone"]) }).strict(),
]);
export type RestoreItem = z.infer<typeof item>;
export interface RestoreJournal { readonly id: string; readonly directory: string; readonly rootsHash: string; readonly items: RestoreItem[]; phase: "installing" | "complete" | "rollback" | "undoing" | "undone"; validBytes: number }
export function canonicalFilePath(path: string): string {
  let ancestor = resolve(path); const tail: string[] = [];
  for (;;) {
    try { lstatSync(ancestor); return join(realpathSync.native(ancestor), ...tail.reverse()); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; const parent = dirname(ancestor); if (parent === ancestor) throw error; tail.push(basename(ancestor)); ancestor = parent; }
  }
}
export const rootsIdentity = (roots: DataRoots) => createHash("sha256").update(JSON.stringify([realpathSync.native(roots.dataDir), realpathSync.native(roots.configDir)])).digest("hex");

const terminal = z.object({ version: z.literal(1), id: z.string().regex(/^[0-9a-f]{32}$/), rootsHash: digest, phase: z.enum(["complete", "rollback", "undone"]) }).strict();
function terminalState(directory: string, id: string): z.infer<typeof terminal> | undefined {
  const path = join(directory, "terminal.json"), value = stat(path);
  if (!value) return undefined;
  if (!value.isFile() || value.isSymbolicLink()) throw new Error("Invalid linked restore terminal marker");
  if (value.size > 1024) return undefined;
  try { const parsed = terminal.parse(JSON.parse(readFileSync(path, "utf8"))); return parsed.id === id ? parsed : undefined; } catch { return undefined; }
}
function markTerminal(journal: RestoreJournal, phase: "complete" | "rollback" | "undone") {
  const temporary = join(journal.directory, `.terminal-${randomBytes(8).toString("hex")}.tmp`);
  const fd = openSync(temporary, "wx", 0o600);
  try { writeFileSync(fd, JSON.stringify({ version: 1, id: journal.id, rootsHash: journal.rootsHash, phase }) + "\n"); fsyncSync(fd); } finally { closeSync(fd); }
  try { renameSync(temporary, join(journal.directory, "terminal.json")); syncDirectory(journal.directory); }
  finally { if (existsSync(temporary)) unlinkSync(temporary); }
}

function stat(path: string) { try { return lstatSync(path); } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw error; } }
function ordinaryDirectory(path: string) {
  const value = stat(path);
  if (value && (!value.isDirectory() || value.isSymbolicLink())) throw new Error("Restore directory cannot be a link or file");
  return value;
}
export function syncDirectory(path: string): void {
  if (process.platform === "win32") return;
  const fd = openSync(path, "r"); try { fsyncSync(fd); } finally { closeSync(fd); }
}
export function validateRestorePath(value: string): void { ArchiveRecord.parse({ type: "file", root: "data", path: value, size: 0, mode: 0o600 }); }

/** Checks every existing parent without following managed links. */
export function restoreTarget(roots: DataRoots, selected: "data" | "config", path: string, create = false): { path: string; parents: string[] } {
  validateRestorePath(path);
  const base = resolve(selected === "data" ? roots.dataDir : roots.configDir);
  if (!ordinaryDirectory(base)) { if (!create) throw new Error("Restore root does not exist"); mkdirSync(base, { recursive: true, mode: 0o700 }); }
  const parts = path.split("/"), parents: string[] = [];
  let directory = base;
  for (let index = 0; index < parts.length - 1; index++) {
    directory = join(directory, parts[index]!);
    if (!ordinaryDirectory(directory)) { parents.push(parts.slice(0, index + 1).join("/")); if (create) mkdirSync(directory, { mode: 0o700 }); }
  }
  const target = join(base, ...parts), value = stat(target);
  if (value && (!value.isFile() || value.isSymbolicLink())) throw new Error("Restore target must be an ordinary file, not a link");
  return { path: target, parents };
}

export function fileImage(path: string): z.infer<typeof image> | null {
  const value = stat(path); if (!value) return null;
  if (!value.isFile() || value.isSymbolicLink()) throw new Error("Restore cannot read a linked or non-regular file");
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK), hash = createHash("sha256"), buffer = Buffer.alloc(64 * 1024);
  try {
    const opened = fstatSync(fd);
    if (!opened.isFile() || opened.dev !== value.dev || opened.ino !== value.ino || opened.size !== value.size || opened.mtimeMs !== value.mtimeMs || opened.ctimeMs !== value.ctimeMs) throw new Error("A restore file changed before reading");
    for (let bytes=readSync(fd,buffer,0,buffer.length,null);bytes>0;bytes=readSync(fd,buffer,0,buffer.length,null)) hash.update(buffer.subarray(0,bytes)); }
  finally { closeSync(fd); }
  const after = lstatSync(path);
  if (after.dev !== value.dev || after.ino !== value.ino || after.size !== value.size || after.mtimeMs !== value.mtimeMs || after.ctimeMs !== value.ctimeMs) throw new Error("A restore file changed while reading");
  return { sha256: hash.digest("hex"), size: value.size, mode: value.mode & 0o777 };
}
export const imagesEqual = (left: z.infer<typeof image> | null, right: z.infer<typeof image> | null) => left === null || right === null ? left === right : left.sha256 === right.sha256 && left.size === right.size && left.mode === right.mode;

export function appendRestoreEvent(journal: RestoreJournal, raw: z.input<typeof event>): void {
  const value = event.parse(raw), path = join(journal.directory, "journal.ndjson");
  if (value.type === "begin-undo" && existsSync(join(journal.directory, "terminal.json"))) { unlinkSync(join(journal.directory, "terminal.json")); syncDirectory(journal.directory); }
  const existing = stat(path); if (existing && (!existing.isFile() || existing.isSymbolicLink())) throw new Error("Invalid restore journal file");
  // Windows append-only handles cannot truncate an incomplete tail. Open without
  // append or truncation, verify the opened identity, then write at the durable offset.
  const flags = constants.O_WRONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK | (existing ? 0 : constants.O_CREAT | constants.O_EXCL);
  const fd = openSync(path, flags, 0o600);
  try {
    const opened = fstatSync(fd);
    if (!opened.isFile() || opened.size < journal.validBytes || (existing && (opened.dev !== existing.dev || opened.ino !== existing.ino))) throw new Error("Restore journal changed before append");
    ftruncateSync(fd, journal.validBytes);
    const line = Buffer.from(JSON.stringify(value) + "\n");
    let written = 0;
    while (written < line.length) {
      const count = writeSync(fd, line, written, line.length - written, journal.validBytes + written);
      if (!count) throw new Error("Restore journal write did not complete");
      written += count;
    }
    fsyncSync(fd); journal.validBytes += written;
  } finally { closeSync(fd); }
  syncDirectory(journal.directory);
  if (value.type === "complete" || value.type === "rollback" || value.type === "undone") markTerminal(journal, value.type);
}

export function createRestoreJournal(roots: DataRoots): RestoreJournal {
  const parent = join(roots.dataDir, "lifecycle", "restore"); ordinaryDirectory(parent); mkdirSync(parent, { recursive: true, mode: 0o700 });
  const id = randomBytes(16).toString("hex"), directory = join(parent, id); mkdirSync(directory, { mode: 0o700 });
  const journal: RestoreJournal = { id, directory, rootsHash: rootsIdentity(roots), items: [], phase: "installing", validBytes: 0 };
  appendRestoreEvent(journal, { type: "start", version: 1, id, rootsHash: journal.rootsHash }); syncDirectory(parent); return journal;
}

export function readRestoreJournal(dataDir: string, id: string): RestoreJournal {
  if (!/^[0-9a-f]{32}$/.test(id)) throw new Error("Invalid restore recovery identity");
  const parent = join(dataDir, "lifecycle", "restore"), directory = join(parent, id);
  ordinaryDirectory(parent); ordinaryDirectory(directory);
  const path = join(directory, "journal.ndjson"), value = stat(path);
  const abandoned = (): RestoreJournal => {
    const names = readdirSync(directory).filter(name => name !== "journal.ndjson");
    const onlyEmptyBefore = names.length === 0 || names.length === 1 && names[0] === "before" && ordinaryDirectory(join(directory, "before")) && readdirSync(join(directory, "before")).length === 0;
    if (!onlyEmptyBefore || terminalState(directory, id)) throw new Error("Restore journal header is incomplete");
    return { id, directory, rootsHash: "0".repeat(64), items: [], phase: "rollback", validBytes: 0 };
  };
  if (!value) return abandoned();
  if (!value.isFile() || value.isSymbolicLink() || value.size > 64 * 1024 ** 2) throw new Error("Restore journal is missing, linked, or too large");
  const raw = readFileSync(path, "utf8");
  const text = raw.slice(0, raw.lastIndexOf("\n") + 1);
  if (!text) return abandoned();
  let journal: RestoreJournal | undefined;
  for (const line of text.trimEnd().split("\n")) {
    const record = event.parse(JSON.parse(line));
    if (record.type === "start") { if (journal || record.id !== id) throw new Error("Invalid restore journal header"); journal = { id, directory, rootsHash: record.rootsHash, items: [], phase: "installing", validBytes: 0 }; }
    else {
      if (!journal) throw new Error("Restore journal header is missing");
      if (record.type === "prepare") {
        if (journal.phase !== "installing" || record.item.number !== journal.items.length || journal.items.length >= 100_000) throw new Error("Invalid restore journal sequence");
        validateRestorePath(record.item.path); record.item.parents.forEach(validateRestorePath); journal.items.push(record.item);
      } else if (record.type === "installed") { if (!journal.items[record.number]) throw new Error("Unknown restore journal entry"); }
      else if (record.type === "begin-undo") journal.phase = "undoing";
      else journal.phase = record.type;
    }
  }
  if (!journal) throw new Error("Restore journal header is missing"); journal.validBytes = Buffer.byteLength(text); return journal;
}

export function restoreJournals(dataDir: string, pendingOnly = false): RestoreJournal[] {
  ordinaryDirectory(dataDir); ordinaryDirectory(join(dataDir, "lifecycle"));
  const path = join(dataDir, "lifecycle", "restore"); if (!ordinaryDirectory(path)) return [];
  return readdirSync(path).filter(id => /^[0-9a-f]{32}$/.test(id)).filter(id => {
    ordinaryDirectory(join(path, id)); return !pendingOnly || !terminalState(join(path, id), id);
  }).map(id => readRestoreJournal(dataDir, id));
}
export const hasPendingDataRestore = (dataDir: string) => restoreJournals(dataDir, true).some(journal => journal.phase === "installing" || journal.phase === "undoing");

export function atomicRestoreCopy(source: string, target: string, mode: number): void {
  const temporary = join(dirname(target), `.mermaide-restore-${randomBytes(16).toString("hex")}.tmp`);
  try {
    if (process.platform === "win32") {
      verifyWindowsPrivatePath(dirname(target), true);
      verifyWindowsPrivatePath(source, false);
      verifyExistingWindowsPrivateFile(target);
    }
    copyFileSync(source, temporary, constants.COPYFILE_EXCL);
    // Obtain a writable Windows handle before restoring a potentially read-only mode.
    if (process.platform === "win32") { verifyWindowsPrivatePath(temporary, false); chmodSync(temporary, mode | 0o200); }
    const fd = openSync(temporary, process.platform === "win32" ? "r+" : "r");
    try { chmodSync(temporary, mode); fsyncSync(fd); } finally { closeSync(fd); }
    const existing = process.platform === "win32" ? stat(target) : undefined;
    if (existing && !(existing.mode & 0o200)) windowsPrivacy().replaceReadonlyFile(resolve(temporary), resolve(target));
    else renameSync(temporary, target);
    if (process.platform === "win32") verifyWindowsPrivatePath(target, false);
    syncDirectory(dirname(target));
  } finally {
    if (existsSync(temporary)) {
      if (process.platform === "win32") chmodSync(temporary, 0o600);
      unlinkSync(temporary);
    }
  }
}

/** Refuses to overwrite a change made after installation. Root directories stay fixed. */
export function validateRestoreRecovery(roots: DataRoots, journal: RestoreJournal): void {
  if (journal.rootsHash !== rootsIdentity(roots)) throw new Error("Restore recovery belongs to different data roots");
  for (const entry of journal.items) {
    const target = restoreTarget(roots, entry.root, entry.path).path, current = fileImage(target);
    if (!imagesEqual(current, entry.before) && !imagesEqual(current, entry.after)) throw new Error("Restore recovery conflicts with a newer file; recovery data was retained");
    if (entry.before && !imagesEqual(current, entry.before)) {
      const saved = fileImage(join(journal.directory, "before", String(entry.number)));
      if (!saved || saved.sha256 !== entry.before.sha256 || saved.size !== entry.before.size) throw new Error("Restore backup hash mismatch");
    }
  }
}

export function rollbackRestore(roots: DataRoots, journal: RestoreJournal, terminal: "rollback" | "undone"): void {
  validateRestoreRecovery(roots, journal);
  for (const entry of [...journal.items].reverse()) {
    const target = restoreTarget(roots, entry.root, entry.path, true).path;
    if (!imagesEqual(fileImage(target), entry.before)) {
      if (entry.before) {
        const backup = join(journal.directory, "before", String(entry.number));
        const saved = fileImage(backup);
        if (!saved || saved.sha256 !== entry.before.sha256 || saved.size !== entry.before.size) throw new Error("Restore backup hash mismatch");
        atomicRestoreCopy(backup, target, entry.before.mode);
      } else if (existsSync(target)) { unlinkSync(target); syncDirectory(dirname(target)); }
    }
    for (const parent of [...entry.parents].reverse()) {
      const path = join(entry.root === "data" ? roots.dataDir : roots.configDir, parent);
      ordinaryDirectory(path);
      try { rmdirSync(path); } catch (error) { if (!["ENOENT", "ENOTEMPTY", "EEXIST"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error; }
    }
  }
  appendRestoreEvent(journal, { type: terminal }); journal.phase = terminal;
}
