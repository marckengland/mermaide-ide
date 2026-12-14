import { constants, closeSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { acquireExclusiveLock } from "../database.ts";
import type { DataRoots } from "./types.ts";

import { RetentionPolicy, RetentionPatch } from "@mermaide/protocol";
export { RetentionPolicy, RetentionPatch };
const defaults = { version: 1, revision: 0, sessionsDays: 180, telemetryDays: null, snapshots: { count: 50, days: 7, maxBytes: 2 * 1024 ** 3 }, toolOutputDays: 14, docsCacheDays: 90 };

function policyDirectory(roots: DataRoots, create: boolean): string {
  const path = join(roots.dataDir, "lifecycle");
  for (const dir of [roots.dataDir, path]) {
    let stat;
    try { stat = lstatSync(dir); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      if (!create) continue;
      mkdirSync(dir, { recursive: true, mode: 0o700 }); stat = lstatSync(dir);
    }
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error("Retention policy requires an owned directory, not a link");
  }
  return path;
}

export function readRetention(roots: DataRoots): RetentionPolicy {
  const path = join(policyDirectory(roots, false), "retention.json");
  let before;
  try { before = lstatSync(path); } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return RetentionPolicy.parse(defaults); throw error; }
  if (!before.isFile() || before.isSymbolicLink() || before.size > 64_000) throw new Error("Invalid or linked retention policy file");
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const after = fstatSync(fd);
    if (!after.isFile() || after.dev !== before.dev || after.ino !== before.ino || after.size > 64_000) throw new Error("Retention policy changed while reading");
    return RetentionPolicy.parse(JSON.parse(readFileSync(fd, "utf8")));
  } finally { closeSync(fd); }
}

export function writeRetention(roots: DataRoots, raw: z.input<typeof RetentionPatch>, expectedRevision: number): RetentionPolicy {
  const patch = RetentionPatch.parse(raw);
  if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0) throw new Error("Invalid retention revision");
  const directory = policyDirectory(roots, true), lockPath = join(directory, "retention.lock.db");
  let lockStat;
  try { lockStat = lstatSync(lockPath); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  if (lockStat && (!lockStat.isFile() || lockStat.isSymbolicLink())) throw new Error("Invalid retention lock file");
  const lock = acquireExclusiveLock(lockPath);
  if (!lock) throw new Error("Retention settings are being updated; reload the revision");
  let temporary: string | undefined;
  try {
    const previous = readRetention(roots);
    if (previous.revision !== expectedRevision) throw new Error("Retention revision changed; reload before saving");
    const next = RetentionPolicy.parse({ ...previous, ...patch, revision: previous.revision + 1 });
    temporary = join(directory, `.retention-${randomUUID()}.tmp`);
    const fd = openSync(temporary, "wx", 0o600);
    try { writeFileSync(fd, JSON.stringify(next) + "\n"); fsyncSync(fd); } finally { closeSync(fd); }
    renameSync(temporary, join(directory, "retention.json")); temporary = undefined;
    return next;
  } finally {
    if (temporary) try { unlinkSync(temporary); } catch { /* A failed write may not have created the file. */ }
    lock.release();
  }
}
