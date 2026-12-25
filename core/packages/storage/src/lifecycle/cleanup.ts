import { chmodSync, closeSync, constants, copyFileSync, fstatSync, fsyncSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { createHash, randomBytes } from "node:crypto";
import { dirname, join, relative } from "node:path";
import { tmpdir } from "node:os";
import { z } from "zod";
import { StorageCategory, type RetentionPolicy } from "@mermaide/protocol";
import type { DataRoots, StorageEntry } from "./types.ts";
import { inspectStorage, storageCategory } from "./inventory.ts";
import { withDataMaintenance } from "./maintenance.ts";
import { readRetention } from "./settings.ts";
import { selectFileRetention } from "./retention.ts";
import { appendRestoreEvent, atomicRestoreCopy, createRestoreJournal, fileImage, hasPendingDataRestore, imagesEqual, restoreTarget, rollbackRestore, rootsIdentity, syncDirectory, type RestoreJournal, type RestoreItem } from "./restore-journal.ts";

export interface CleanupRequest { readonly category: z.infer<typeof StorageCategory>; readonly mode: "retention" | "all" }
const requestSchema = z.object({ category: StorageCategory, mode: z.enum(["retention", "all"]) }).strict();
const candidate = z.object({ id: z.string().min(1).max(4096), path: z.string().min(1).max(4096), bytes: z.number().nonnegative().finite(), reason: z.string().max(500) }).strict();
export type CleanupCandidate = z.infer<typeof candidate>;
export interface CleanupSelection { readonly candidates: readonly CleanupCandidate[]; readonly protectedRecords: number; readonly inputs: readonly string[]; readonly payload: unknown }
export interface CleanupReplacement { readonly path: string; readonly source: string | null }
export interface CleanupAdapter {
  prepare(roots: DataRoots, request: CleanupRequest, policy: RetentionPolicy, now: number): Promise<CleanupSelection>;
  stage(roots: DataRoots, request: CleanupRequest, selection: CleanupSelection, directory: string): Promise<readonly CleanupReplacement[]>;
}
const input = z.object({ path: z.string(), image: z.object({ sha256: z.string(), size: z.number(), mode: z.number() }).strict(), dev: z.number(), ino: z.number(), mtimeMs: z.number(), ctimeMs: z.number(), lastReadMs: z.number().optional() }).strict();
const stored = z.object({ version: z.literal(1), id: z.string().regex(/^[a-f0-9]{32}$/), rootsHash: z.string(), request: requestSchema, revision: z.number(), createdAt: z.number(), expiresAt: z.number(), candidates: z.array(candidate).max(100000), protectedRecords: z.number(), inputs: z.array(input).max(100000), payload: z.unknown(), adapted: z.boolean(), notice: z.string(), approvalHash: z.string() }).strict();
export type CleanupPlan = z.infer<typeof stored>;
const digest = (plan: Omit<CleanupPlan, "approvalHash">) => createHash("sha256").update(JSON.stringify(plan, (_key, value: unknown) => value !== null && typeof value === "object" && !Array.isArray(value) ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b))) : value)).digest("hex");
const cancelled = (signal?: AbortSignal) => { if (signal?.aborted) throw new Error("Cleanup stopped by cancellation"); };

function planPath(roots: DataRoots, id: string, create = false): string {
  if (!/^[a-f0-9]{32}$/.test(id)) throw new Error("Invalid cleanup plan ID");
  return restoreTarget(roots, "data", `lifecycle/cleanup/${id}.json`, create).path;
}
function capture(roots: DataRoots, path: string, category: CleanupRequest["category"]): z.infer<typeof input> {
  const target = restoreTarget(roots, "data", path).path, before = lstatSync(target), image = fileImage(target), after = lstatSync(target);
  if (!image || before.dev !== after.dev || before.ino !== after.ino || before.size !== after.size || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs) throw new Error("Cleanup input changed while preparing the preview");
  return { path, image, dev: after.dev, ino: after.ino, mtimeMs: after.mtimeMs, ctimeMs: after.ctimeMs, ...(category === "docs_cache" ? { lastReadMs: after.atimeMs } : {}) };
}
function validateInputs(roots: DataRoots, inputs: CleanupPlan["inputs"]): void {
  for (const expected of inputs) {
    const path = restoreTarget(roots, "data", expected.path).path, stat = lstatSync(path);
    if (!stat.isFile() || stat.isSymbolicLink()) throw new Error("Cleanup input became a link or non-file");
    if (stat.dev !== expected.dev || stat.ino !== expected.ino || stat.size !== expected.image.size || stat.mtimeMs !== expected.mtimeMs || stat.ctimeMs !== expected.ctimeMs || expected.lastReadMs !== undefined && stat.atimeMs !== expected.lastReadMs || !imagesEqual(fileImage(path), expected.image)) throw new Error("Cleanup input changed after preview; prepare a new review");
  }
}

export async function prepareCleanup(roots: DataRoots, raw: CleanupRequest, options: { readonly adapter?: CleanupAdapter; readonly now?: number } = {}): Promise<CleanupPlan> {
  const request = requestSchema.parse(raw);
  return withDataMaintenance(roots, async () => {
    if (hasPendingDataRestore(roots.dataDir)) throw new Error("Recover interrupted maintenance before cleanup");
    const report = await inspectStorage(roots); if (!report.complete) throw new Error("Storage inventory is unavailable; cleanup refused");
    const policy = readRetention(roots), now = options.now ?? Date.now(), adapted = ["sessions", "telemetry", "snapshots"].includes(request.category);
    let selection: CleanupSelection;
    if (adapted) {
      if (!options.adapter) throw new Error("A trusted database/snapshot cleanup adapter is required");
      selection = await options.adapter.prepare(roots, request, policy, now);
    } else {
      const entries = report.entries.filter((entry): entry is StorageEntry => entry.root === "data" && entry.category === request.category && entry.kind === "file");
      const days = request.category === "tool_output" ? policy.toolOutputDays : request.category === "docs_cache" ? policy.docsCacheDays : null;
      const rows = entries.map(entry => ({ id: entry.relativePath, entry, atMs: request.category === "docs_cache" ? Math.max(entry.mtimeMs, lstatSync(join(roots.dataDir, entry.relativePath)).atimeMs) : entry.mtimeMs }));
      const selected = selectFileRetention(rows, { now, days, all: request.mode === "all" });
      selection = { candidates: selected.remove.map(x => ({ id: x.id, path: x.id, bytes: x.entry.size, reason: request.mode === "all" ? "Selected category cleanup" : "Retention age exceeded" })), protectedRecords: selected.keep.length + report.entries.filter(x => x.category === request.category && x.kind === "link").length, inputs: selected.remove.map(x => x.id), payload: null };
    }
    const body: Omit<CleanupPlan, "approvalHash"> = { version: 1, id: randomBytes(16).toString("hex"), rootsHash: rootsIdentity(roots), request, revision: policy.revision, createdAt: now, expiresAt: now + 30 * 60_000, candidates: [...selection.candidates], protectedRecords: selection.protectedRecords, inputs: [...new Set(selection.inputs)].map(path => capture(roots, path, request.category)), payload: selection.payload, adapted, notice: "This removes retained data that may still be restorable. Keep a recovery copy to undo, or explicitly discard it for permanent removal. Financial facts and protected records remain." };
    const plan = stored.parse({ ...body, approvalHash: digest(body) }), path = planPath(roots, body.id, true);
    const fd = openSync(path, "wx", 0o600); try { writeFileSync(fd, JSON.stringify(plan)); fsyncSync(fd); } finally { closeSync(fd); } syncDirectory(dirname(path));
    return plan;
  });
}

export async function applyCleanup(roots: DataRoots, options: { readonly planId: string; readonly approvalHash: string; readonly confirmed: boolean; readonly recovery: "keep" | "discard"; readonly adapter?: CleanupAdapter; readonly signal?: AbortSignal; readonly onProgress?: (files: number) => void }): Promise<{ recoveryId: string | null; files: number; reclaimedBytes: number; recoverableBytes: number }> {
  if (options.confirmed !== true) throw new Error("Explicit cleanup confirmation is required");
  if (options.recovery !== "keep" && options.recovery !== "discard") throw new Error("Choose whether to keep a recovery copy");
  return withDataMaintenance(roots, async () => {
    if (hasPendingDataRestore(roots.dataDir)) throw new Error("Recover interrupted maintenance before cleanup");
    const fd = openSync(planPath(roots, options.planId), constants.O_RDONLY | constants.O_NOFOLLOW);
    let plan: CleanupPlan;
    try { const stat = fstatSync(fd); if (!stat.isFile() || stat.size > 64 * 1024 * 1024) throw new Error("Invalid cleanup review"); plan = stored.parse(JSON.parse(readFileSync(fd, "utf8"))); } finally { closeSync(fd); }
    const { approvalHash, ...body } = plan;
    if (plan.id !== options.planId || plan.rootsHash !== rootsIdentity(roots) || digest(body) !== approvalHash || approvalHash !== options.approvalHash) throw new Error("The reviewed cleanup hash changed");
    if (Date.now() > plan.expiresAt) throw new Error("Cleanup review expired; prepare a new preview");
    if (readRetention(roots).revision !== plan.revision) throw new Error("Retention policy revision changed; prepare a new preview");
    cancelled(options.signal); validateInputs(roots, plan.inputs);
    if (!plan.candidates.length) return { recoveryId: null, files: 0, reclaimedBytes: 0, recoverableBytes: 0 };
    const scratch = mkdtempSync(join(tmpdir(), "mermaide-cleanup-")); let journal: RestoreJournal | undefined;
    try {
      const beforeUsage = await inspectStorage(roots);
      const actions = plan.adapted ? await (() => { if (!options.adapter) throw new Error("A trusted cleanup adapter is required"); return options.adapter.stage(roots, plan.request, { candidates: plan.candidates, protectedRecords: plan.protectedRecords, inputs: plan.inputs.map(x => x.path), payload: plan.payload }, scratch); })() : plan.candidates.map(x => ({ path: x.path, source: null }));
      const targets = new Set<string>();
      for (const action of actions) {
        const target = restoreTarget(roots, "data", action.path).path;
        const category = storageCategory(roots.dataDir, target);
        if (category !== plan.request.category && !(plan.request.category === "snapshots" && /^workspaces\/[a-f0-9]{32}\/core\.db(?:-wal|-shm)?$/.test(action.path))) throw new Error("Cleanup adapter selected an unrelated category");
        if (targets.has(action.path)) throw new Error("Duplicate cleanup target"); targets.add(action.path);
        if (action.source && (relative(scratch, action.source).startsWith("..") || !fileImage(action.source))) throw new Error("Cleanup source is outside private staging");
        if (!plan.inputs.some(x => x.path === action.path) && fileImage(target)) throw new Error("Unreviewed cleanup destination exists");
      }
      // The adapter may take time; revalidate the complete reviewed input set before the first write.
      cancelled(options.signal); validateInputs(roots, plan.inputs);
      journal = createRestoreJournal(roots); mkdirSync(join(journal.directory, "before"), { mode: 0o700 }); syncDirectory(journal.directory);
      let recoverableBytes = 0;
      for (const action of actions) {
        cancelled(options.signal);
        const target = restoreTarget(roots, "data", action.path), before = fileImage(target.path), after = action.source ? fileImage(action.source) : null;
        const expected = plan.inputs.find(x => x.path === action.path);
        if (expected) {
          const current = lstatSync(target.path);
          if (current.dev !== expected.dev || current.ino !== expected.ino || current.mtimeMs !== expected.mtimeMs || current.ctimeMs !== expected.ctimeMs || !imagesEqual(before, expected.image)) throw new Error("Cleanup input changed before removal");
        } else if (before) throw new Error("Cleanup input changed before removal");
        const number = journal.items.length;
        if (before) {
          const backup = join(journal.directory, "before", String(number)); copyFileSync(target.path, backup); chmodSync(backup, 0o600);
          const backupFd = openSync(backup, "r+"); try { fsyncSync(backupFd); } finally { closeSync(backupFd); }
          if (!imagesEqual({ ...fileImage(backup)!, mode: before.mode }, before) || !imagesEqual(fileImage(target.path), before)) throw new Error("Cleanup input changed while backing up");
          syncDirectory(dirname(backup));
          // Match the inventory's logical-byte estimate on Windows.
          const backupStat = lstatSync(backup);
          recoverableBytes += process.platform === "win32" ? backupStat.size : backupStat.blocks * 512;
        }
        const item: RestoreItem = { number, root: "data", path: action.path, before, after, parents: target.parents };
        appendRestoreEvent(journal, { type: "prepare", item }); journal.items.push(item);
        const destination = restoreTarget(roots, "data", action.path, true).path;
        if (!imagesEqual(fileImage(destination), before)) throw new Error("Cleanup input changed before replacement");
        if (action.source && after) atomicRestoreCopy(action.source, destination, after.mode);
        else if (before) { unlinkSync(destination); syncDirectory(dirname(destination)); }
        if (!imagesEqual(fileImage(destination), after)) throw new Error("Cleanup replacement changed");
        appendRestoreEvent(journal, { type: "installed", number }); options.onProgress?.(number + 1);
      }
      cancelled(options.signal); appendRestoreEvent(journal, { type: "complete" }); journal.phase = "complete";
      if (options.recovery === "discard") { rmSync(join(journal.directory, "before"), { recursive: true }); syncDirectory(journal.directory); recoverableBytes = 0; }
      const afterUsage = await inspectStorage(roots);
      return { recoveryId: options.recovery === "keep" ? journal.id : null, files: actions.length, reclaimedBytes: Math.max(0, (beforeUsage.totalBytes ?? 0) - (afterUsage.totalBytes ?? 0)), recoverableBytes };
    } catch (error) { if (journal?.phase === "installing") rollbackRestore(roots, journal, "rollback"); throw error; }
    finally { rmSync(scratch, { recursive: true, force: true }); }
  });
}
