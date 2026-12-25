import { createReadStream, createWriteStream, closeSync, constants, copyFileSync, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync, mkdtempSync, openSync, readSync, rmSync, unlinkSync, writeSync } from "node:fs";
import { resolve, dirname, join, relative, sep } from "node:path";
import { tmpdir } from "node:os";
import { createHash, randomUUID } from "node:crypto";
import { createGzip, createGunzip } from "node:zlib";
import { pipeline } from "node:stream/promises";
import { once } from "node:events";
import Database from "better-sqlite3";
import { inspectStorage } from "./inventory.ts";
import { withDataMaintenance } from "./maintenance.ts";
import { canonicalFilePath, hasPendingDataRestore } from "./restore-journal.ts";
import { archiveDatabaseVersion } from "./database-version.ts";
import { ARCHIVE_CHUNK_BYTES, ARCHIVE_RECORD_BYTES, ArchiveRecord, managedDatabase, manifestDigest, portableArchiveIdentity, validateManagedArchivePath, omission, type ArchiveManifest } from "./archive-format.ts";
import type { DataRoots, StorageEntry } from "./types.ts";

export type { ArchiveManifest } from "./archive-format.ts";
export { manifestDigest } from "./archive-format.ts";
export interface ArchiveLimits { readonly maxBytes?: number; readonly maxFiles?: number }
const inside = (root: string, path: string) => { const value = relative(resolve(root), path); return value === "" || value !== ".." && !value.startsWith(`..${sep}`) && !value.startsWith(sep) && !/^[A-Za-z]:/.test(value); };
const same = (stat: ReturnType<typeof fstatSync>, entry: StorageEntry) => stat.isFile() && stat.dev === entry.dev && stat.ino === entry.ino && stat.size === entry.size && stat.mtimeMs === entry.mtimeMs && stat.ctimeMs === entry.ctimeMs;

export async function exportData(roots: DataRoots, destination: string, options: ArchiveLimits = {}): Promise<{ path: string; files: number; bytes: number; manifestSha256: string }> {
  const maxBytes = options.maxBytes ?? 50 * 1024 ** 3, maxFiles = options.maxFiles ?? 100_000;
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || !Number.isSafeInteger(maxFiles) || maxFiles < 1 || maxFiles > 100_000) throw new Error("Invalid archive size limit");
  const target = resolve(destination);
  if (inside(canonicalFilePath(roots.dataDir), canonicalFilePath(target)) || inside(canonicalFilePath(roots.configDir), canonicalFilePath(target))) throw new Error("Choose an archive destination outside the configuration and data roots");
  return withDataMaintenance(roots, async () => {
    if (hasPendingDataRestore(roots.dataDir)) throw new Error("Recover the interrupted data restore before exporting");
    const inventory = await inspectStorage(roots, { omitWorktrees: true });
    if (!inventory.complete) throw new Error("Storage inventory is incomplete; no archive was published");
    const scratch = mkdtempSync(join(tmpdir(), "mermaide-export-")), temporary = join(dirname(target), `.mermaide-backup-${randomUUID()}.tmp`);
    const gzip = createGzip(), output = createWriteStream(temporary, { flags: "wx", mode: 0o600 });
    const finished = pipeline(gzip, output); void finished.catch(() => {});
    const write = async (raw: ArchiveRecord) => { const record = ArchiveRecord.parse(raw); if (!gzip.write(JSON.stringify(record) + "\n")) await once(gzip, "drain"); };
    const manifest: ArchiveManifest = { version: 1, createdAt: new Date().toISOString(), files: [], omissions: [], databases: [] };
    let total = 0;
    try {
      await write({ type: "header", version: 1, createdAt: manifest.createdAt });
      for (const entry of inventory.entries) {
        if (entry.kind === "directory") {
          if (entry.root === "data" && entry.relativePath.normalize("NFC").toLowerCase() === "worktrees") {
            const item = { root: entry.root, path: entry.relativePath, reason: omission(entry.root, entry.relativePath)! };
            manifest.omissions.push(item); await write({ type: "omit", ...item });
          }
          continue;
        }
        const reason = omission(entry.root, entry.relativePath) ?? (entry.kind !== "file" ? "Linked or non-regular file was not followed" : null);
        if (reason) { const item = { root: entry.root, path: entry.relativePath, reason }; manifest.omissions.push(item); await write({ type: "omit", ...item }); continue; }
        validateManagedArchivePath(entry.root, entry.relativePath);
        const source = join(entry.root === "data" ? roots.dataDir : roots.configDir, entry.relativePath);
        if (!same(lstatSync(source), entry)) throw new Error("A source file changed before export");
        let input = source, databaseVersion: number | undefined;
        if (managedDatabase(entry.root, entry.relativePath)) {
          input = join(scratch, `${manifest.files.length}.db`);
          const db = new Database(source, { readonly: true, fileMustExist: true });
          try { databaseVersion = archiveDatabaseVersion(db); db.prepare("VACUUM INTO ?").run(input); }
          finally { db.close(); }
        }
        const fd = openSync(input, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
        try {
          const stat = fstatSync(fd);
          if (!stat.isFile() || input === source && !same(stat, entry)) throw new Error("A source file changed during export");
          if (manifest.files.length >= maxFiles || total + stat.size > maxBytes) throw new Error("Archive size limit exceeded");
          const mode = stat.mode & 0o111 ? 0o700 : 0o600;
          await write({ type: "file", root: entry.root, path: entry.relativePath, size: stat.size, mode, ...(databaseVersion === undefined ? {} : { databaseVersion }) });
          const digest = createHash("sha256"), buffer = Buffer.alloc(ARCHIVE_CHUNK_BYTES);
          let size = 0;
          for (let bytes = readSync(fd, buffer, 0, buffer.length, null); bytes > 0; bytes = readSync(fd, buffer, 0, buffer.length, null)) {
            size += bytes; if (size > stat.size) throw new Error("A source file grew during export");
            const chunk = buffer.subarray(0, bytes); digest.update(chunk); await write({ type: "chunk", data: chunk.toString("base64") });
          }
          if (size !== stat.size || input === source && !same(fstatSync(fd), entry) || !same(lstatSync(source), entry)) throw new Error("A source file changed during export");
          const sha256 = digest.digest("hex"); await write({ type: "end-file", sha256 });
          manifest.files.push({ root: entry.root, path: entry.relativePath, size, mode, sha256 }); total += size;
          if (databaseVersion !== undefined) manifest.databases.push({ root: entry.root, path: entry.relativePath, version: databaseVersion });
        } finally { closeSync(fd); if (input !== source) rmSync(input, { force: true }); }
      }
      const manifestSha256 = manifestDigest(manifest);
      await write({ type: "complete", manifestSha256, files: manifest.files.length, bytes: total, omissions: manifest.omissions.length });
      gzip.end(); await finished;
      const fd = openSync(temporary, "r+"); try { fsyncSync(fd); } finally { closeSync(fd); }
      try { linkSync(temporary, target); }
      catch (error) { if (["EPERM", "ENOTSUP", "EOPNOTSUPP"].includes((error as NodeJS.ErrnoException).code ?? "")) copyFileSync(temporary, target, constants.COPYFILE_EXCL); else throw error; }
      unlinkSync(temporary);
      return { path: target, files: manifest.files.length, bytes: total, manifestSha256 };
    } catch (error) { gzip.destroy(); output.destroy(); await finished.catch(() => {}); rmSync(temporary, { force: true }); throw error; }
    finally { rmSync(scratch, { recursive: true, force: true }); }
  });
}

export async function inspectArchive(path: string, limits: ArchiveLimits = {}): Promise<ArchiveManifest> { return verifyArchive(path, limits); }

/** Verification never installs into user roots; a failed private stage is removed completely. */
export async function verifyArchive(path: string, options: ArchiveLimits & { readonly stageDir?: string } = {}): Promise<ArchiveManifest> {
  const maxBytes = options.maxBytes ?? 50 * 1024 ** 3, maxFiles = options.maxFiles ?? 100_000;
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || !Number.isSafeInteger(maxFiles) || maxFiles < 1 || maxFiles > 100_000) throw new Error("Invalid archive size limit");
  let staged = false, fd: number | undefined;
  const source = createReadStream(path), unzip = createGunzip(), finished = pipeline(source, unzip); void finished.catch(() => {});
  let manifest: ArchiveManifest | undefined, current: Extract<ArchiveRecord, { type: "file" }> | undefined;
  let hash = createHash("sha256"), fileBytes = 0, total = 0, complete = false, records = 0;
  const seen = new Set<string>(), decoder = new TextDecoder("utf8", { fatal: true });
  const consume = (line: Buffer) => {
    if (++records > 2_000_000 || line.length > ARCHIVE_RECORD_BYTES) throw new Error("Archive record size limit exceeded");
    const record = ArchiveRecord.parse(JSON.parse(decoder.decode(line)));
    if (complete) throw new Error("Archive data follows its termination record");
    if (record.type === "header") { if (manifest) throw new Error("Duplicate archive header"); manifest = { version: 1, createdAt: record.createdAt, files: [], omissions: [], databases: [] }; return; }
    if (!manifest) throw new Error("Archive header is missing");
    if (record.type === "file") {
      if (managedDatabase(record.root, record.path) !== (record.databaseVersion !== undefined)) throw new Error("Database schema version metadata does not match its managed path");
      if (current) throw new Error("An archive file is incomplete");
      validateManagedArchivePath(record.root, record.path);
      const identity = portableArchiveIdentity(record.root, record.path);
      if (seen.has(identity)) throw new Error("Duplicate archive path"); seen.add(identity);
      if (seen.size > maxFiles || total + record.size > maxBytes) throw new Error("Archive size limit exceeded");
      if (omission(record.root, record.path)) throw new Error("Archive path contains runtime credentials or approval state");
      current = record; fileBytes = 0; hash = createHash("sha256");
      if (options.stageDir) {
        const target = join(options.stageDir, record.root, record.path); mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
        fd = openSync(target, "wx", record.mode);
      }
    } else if (record.type === "chunk") {
      if (!current) throw new Error("Archive chunk has no file");
      const bytes = Buffer.from(record.data, "base64");
      if (bytes.toString("base64") !== record.data || bytes.length === 0 || bytes.length > ARCHIVE_CHUNK_BYTES) throw new Error("Invalid archive chunk size");
      fileBytes += bytes.length; total += bytes.length;
      if (fileBytes > current.size || total > maxBytes) throw new Error("Archive file size mismatch");
      hash.update(bytes);
      if (fd !== undefined) { let at = 0; while (at < bytes.length) at += writeSync(fd, bytes, at, bytes.length - at); }
    } else if (record.type === "end-file") {
      if (!current || fileBytes !== current.size || hash.digest("hex") !== record.sha256) throw new Error("Archive file hash or size mismatch");
      if (fd !== undefined) { fsyncSync(fd); closeSync(fd); fd = undefined; }
      const { type, databaseVersion, ...file } = current; manifest.files.push({ ...file, sha256: record.sha256 });
      if (databaseVersion !== undefined) manifest.databases.push({ root: current.root, path: current.path, version: databaseVersion });
      current = undefined;
    } else if (record.type === "omit") {
      if (current || manifest.omissions.length >= 100_000) throw new Error("Invalid archive omission size or position");
      const { type, ...item } = record; manifest.omissions.push(item);
    } else if (record.type === "complete") {
      if (current || record.files !== manifest.files.length || record.bytes !== total || record.omissions !== manifest.omissions.length || record.manifestSha256 !== manifestDigest(manifest)) throw new Error("Archive manifest hash or size mismatch");
      complete = true;
    }
  };
  try {
    if (options.stageDir) { mkdirSync(options.stageDir, { mode: 0o700 }); staged = true; }
    let pending = Buffer.alloc(0);
    for await (const chunk of unzip) {
      pending = Buffer.concat([pending, chunk as Buffer]);
      for (let newline = pending.indexOf(10); newline >= 0; newline = pending.indexOf(10)) { consume(pending.subarray(0, newline)); pending = pending.subarray(newline + 1); }
      if (pending.length > ARCHIVE_RECORD_BYTES) throw new Error("Archive record size limit exceeded");
    }
    await finished;
    if (!complete || current || pending.length || !manifest) throw new Error("Archive has no complete manifest termination");
    return manifest;
  } catch (error) {
    source.destroy(); unzip.destroy(); await finished.catch(() => {});
    if (fd !== undefined) closeSync(fd);
    if (staged) rmSync(options.stageDir!, { recursive: true, force: true });
    throw error;
  }
}
