import { chmodSync, closeSync, copyFileSync, fsyncSync, lstatSync, mkdirSync, mkdtempSync, openSync, rmSync, unlinkSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import { tmpdir } from "node:os";
import Database from "better-sqlite3";
import { archiveDatabaseVersion } from "./database-version.ts";
import { verifyArchive, type ArchiveManifest } from "./archive.ts";
import { managedDatabase, manifestDigest, omission } from "./archive-format.ts";
import { inspectStorage } from "./inventory.ts";
import { withDataMaintenance } from "./maintenance.ts";
import { appendRestoreEvent, atomicRestoreCopy, canonicalFilePath, createRestoreJournal, fileImage, hasPendingDataRestore, imagesEqual, readRestoreJournal, restoreJournals, restoreTarget, rollbackRestore, validateRestoreRecovery, syncDirectory, type RestoreItem, type RestoreJournal } from "./restore-journal.ts";
import type { DataRoots } from "./types.ts";
import { mappedWorkspacePath, validateWorkspaceMap } from "./workspace-map.ts";

export interface RestoreOptions {
  readonly approvalHash: string; readonly overwrite: boolean; readonly signal?: AbortSignal;
  readonly onProgress?: (progress: { readonly phase: "verified" | "installing" | "complete"; readonly files: number }) => void;
  readonly workspaceMap?: Readonly<Record<string, string>>;
  readonly rewriteWorkspaceReferences?: (stage: DataRoots, mappings: Readonly<Record<string, string>>) => void | Promise<void>;
  readonly migrateDatabase?: (path: string, metadata: ArchiveManifest["databases"][number]) => void | Promise<void>;
}
const cancelled = (signal?: AbortSignal) => { if (signal?.aborted) throw new Error("Data import was cancelled"); };
const under = (root: string, path: string) => { const value = relative(resolve(root), path); return value === "" || value !== ".." && !value.startsWith(`..${sep}`) && !value.startsWith(sep) && !/^[A-Za-z]:/.test(value); };

export async function importData(roots: DataRoots, archive: string, options: RestoreOptions): Promise<{ recoveryId: string; files: number; manifestSha256: string }> {
  return withDataMaintenance(roots, async () => {
    if (hasPendingDataRestore(roots.dataDir)) throw new Error("Recover the interrupted restore before importing data");
    const scratch = mkdtempSync(join(tmpdir(), "mermaide-import-")), stageDir = join(scratch, "verified");
    let journal: RestoreJournal | undefined;
    try {
      cancelled(options.signal);
      const manifest = await verifyArchive(archive, { stageDir }), manifestSha256 = manifestDigest(manifest);
      if (manifestSha256 !== options.approvalHash) throw new Error("The reviewed archive manifest hash changed");
      const mappings = validateWorkspaceMap(manifest, options.workspaceMap);
      if (Object.keys(mappings).length && !options.rewriteWorkspaceReferences) throw new Error("Workspace mapping requires a trusted reference migration adapter");
      options.onProgress?.({ phase: "verified", files: 0 }); cancelled(options.signal);
      for (const database of manifest.databases) {
        if (!managedDatabase(database.root, database.path) || !options.migrateDatabase) throw new Error("A database migration adapter is required before restore");
        const path = join(stageDir, database.root, database.path), db = new Database(path, { readonly: true, fileMustExist: true });
        try { if (archiveDatabaseVersion(db) !== database.version) throw new Error("Database migration version does not match the verified manifest"); } finally { db.close(); }
        await options.migrateDatabase(path, database);
      }
      if (Object.keys(mappings).length) await options.rewriteWorkspaceReferences!({ dataDir: join(stageDir, "data"), configDir: join(stageDir, "config") }, mappings);
      const actions: { root: "data" | "config"; path: string; source: string | null; expected: ReturnType<typeof fileImage>; identity: { dev: number; ino: number; mtimeMs: number; ctimeMs: number } | null }[] = [], targets = new Set<string>();
      const add = (selected: "data" | "config", path: string, source: string | null) => {
        if (selected === "data") path = mappedWorkspacePath(path, mappings);
        const target = restoreTarget(roots, selected, path).path;
        const canonical = canonicalFilePath(target), identityKey = canonical.normalize("NFC").toLowerCase();
        if (!under(canonicalFilePath(selected === "data" ? roots.dataDir : roots.configDir), canonical)) throw new Error("Archive path aliases outside its selected root");
        if (source && selected === "data" && omission(selected, relative(canonicalFilePath(roots.dataDir), canonical).split(sep).join("/"))) throw new Error("Archive target aliases protected runtime state");
        if (selected === "config" && under(canonicalFilePath(roots.dataDir), canonical)) throw new Error("Archive configuration paths overlap the data root");
        if (targets.has(identityKey)) throw new Error("Duplicate physical archive target alias"); targets.add(identityKey);
        if (source && omission(selected, path)) throw new Error("Archive contains machine-local runtime state");
        const expected = fileImage(target), stat = expected ? lstatSync(target) : null;
        if (source && expected && !options.overwrite) throw new Error("Data already exists; explicit overwrite approval is required");
        actions.push({ root: selected, path, source, expected, identity: stat ? { dev: stat.dev, ino: stat.ino, mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs } : null });
      };
      for (const file of manifest.files) {
        if (managedDatabase(file.root, file.path)) for (const suffix of ["-wal", "-shm"]) {
          const path = file.path + suffix;
          if (fileImage(restoreTarget(roots, file.root, path).path)) add(file.root, path, null);
        }
        add(file.root, file.path, join(stageDir, file.root, file.path));
      }
      const inventory = await inspectStorage(roots);
      if (!inventory.complete) throw new Error("Destination inventory is incomplete; restore was refused");
      for (const entry of inventory.entries) if (entry.root === "data" && /^(?:config-safety|project|companion)\//.test(entry.relativePath.normalize("NFC").toLowerCase())) {
        if (entry.kind === "link") throw new Error("Linked approval state cannot be restored safely");
        if (entry.kind === "file") add("data", entry.relativePath, null);
      }
      cancelled(options.signal); journal = createRestoreJournal(roots);
      mkdirSync(join(journal.directory, "before"), { mode: 0o700 }); syncDirectory(journal.directory);
      for (const action of actions) {
        cancelled(options.signal);
        const target = restoreTarget(roots, action.root, action.path), before = fileImage(target.path), after = action.source ? fileImage(action.source) : null;
        if (action.source && !after) throw new Error("Verified restore source is missing");
        const current = before ? lstatSync(target.path) : null;
        if (!imagesEqual(before, action.expected) || action.identity && (!current || current.dev !== action.identity.dev || current.ino !== action.identity.ino || current.mtimeMs !== action.identity.mtimeMs || current.ctimeMs !== action.identity.ctimeMs)) throw new Error("Destination changed after the reviewed import preflight");
        const number = journal.items.length;
        if (before) {
          const backup = join(journal.directory, "before", String(number)); copyFileSync(target.path, backup); chmodSync(backup, 0o600);
          const fd = openSync(backup, "r+"); try { fsyncSync(fd); } finally { closeSync(fd); }
          const saved = fileImage(backup);
          if (saved?.sha256 !== before.sha256 || saved.size !== before.size || !imagesEqual(fileImage(target.path), before)) throw new Error("Destination changed before its backup completed");
          syncDirectory(join(journal.directory, "before"));
        }
        const item: RestoreItem = { number, root: action.root, path: action.path, before, after, parents: target.parents };
        appendRestoreEvent(journal, { type: "prepare", item }); journal.items.push(item);
        const destination = restoreTarget(roots, action.root, action.path, true).path;
        if (!imagesEqual(fileImage(destination), before)) throw new Error("Destination changed before replacement");
        if (action.source && after) atomicRestoreCopy(action.source, destination, after.mode);
        else { unlinkSync(destination); syncDirectory(resolve(destination, "..")); }
        if (!imagesEqual(fileImage(destination), after)) throw new Error("Installed data hash changed");
        appendRestoreEvent(journal, { type: "installed", number }); options.onProgress?.({ phase: "installing", files: number + 1 });
      }
      cancelled(options.signal); appendRestoreEvent(journal, { type: "complete" }); journal.phase = "complete";
      options.onProgress?.({ phase: "complete", files: actions.length });
      return { recoveryId: journal.id, files: manifest.files.length, manifestSha256 };
    } catch (error) { if (journal?.phase === "installing") rollbackRestore(roots, journal, "rollback"); throw error; }
    finally { rmSync(scratch, { recursive: true, force: true }); }
  });
}

export async function recoverDataRestore(roots: DataRoots): Promise<{ recovered: boolean }> {
  return withDataMaintenance(roots, async () => {
    let recovered = false;
    for (const journal of restoreJournals(roots.dataDir, true)) if (journal.phase === "installing" || journal.phase === "undoing") { rollbackRestore(roots, journal, journal.phase === "undoing" ? "undone" : "rollback"); recovered = true; }
    return { recovered };
  });
}

export async function restoreDataBackup(roots: DataRoots, id: string): Promise<{ recovered: boolean }> {
  return withDataMaintenance(roots, async () => {
    const journal = readRestoreJournal(roots.dataDir, id);
    if (journal.phase === "undone" || journal.phase === "rollback") return { recovered: false };
    validateRestoreRecovery(roots, journal);
    appendRestoreEvent(journal, { type: "begin-undo" }); journal.phase = "undoing";
    rollbackRestore(roots, journal, "undone"); return { recovered: true };
  });
}
