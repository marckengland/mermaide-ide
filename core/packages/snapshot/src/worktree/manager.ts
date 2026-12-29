import { createHash, randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { link, lstat, mkdir, open, readdir, realpath, rename, unlink } from "node:fs/promises";
import path from "node:path";
import { contained, identity, smallFile, WorktreeGit } from "./git.ts";
import { allocatePorts, portOffsets, validateSettings } from "./ports.ts";
import { WorktreeError, type ProjectPorts, type WorktreeRecord, type WorktreeSettings, type WorktreeState } from "./types.ts";
import type { WorktreeMergeResult, WorktreeReview } from "./types.ts";
import { captureReview, type CapturedWorktreeReview } from "./review.ts";
import { alignSource, mergeDestination, mergeReceipt } from "./merge.ts";
import { WindowsDirectoryAcl } from "./windows-acl.ts";
export type { WorktreeRecord, WorktreeSettings, WorktreeStatus, WorktreeReview, WorktreeFile, WorktreeMergeResult } from "./types.ts";
export { WorktreeError } from "./types.ts";

export interface WorktreeOptions {
  readonly workspace: string;
  readonly dataDir: string;
  readonly readAllowed: (file: string) => boolean | Promise<boolean>;
  readonly projectPorts?: () => ProjectPorts | Promise<ProjectPorts>;
  /** A live Core or worker keeps its worktree, branch, and ports until it stops. */
  readonly inUse?: (root: string) => boolean | Promise<boolean>;
  /** The host holds its normal workspace-ownership lock to prevent a Core starting during cleanup. */
  readonly acquireIdle?: (root: string) => Promise<(() => void | Promise<void>) | undefined>;
}
const missing = (error: unknown): boolean => error instanceof Error && "code" in error && error.code === "ENOENT";
const DEFAULTS: WorktreeSettings = { concurrency: 3, basePort: 3000 };
const STATUSES = new Set(["queued", "creating", "ready", "in_review", "merging", "merged", "failed"]);
const delay = (milliseconds: number) => new Promise<void>(resolve => setTimeout(resolve, milliseconds));

async function directory(file: string, acl?: WindowsDirectoryAcl): Promise<void> {
  await mkdir(file, { mode: 0o700 }).catch((error: unknown) => { if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error; });
  if (acl) return acl.verify([file]);
  await assertPrivateDirectory(file);
}

async function assertPrivateDirectory(file: string): Promise<void> {
  const stat = await lstat(file);
  if (!stat.isDirectory() || stat.isSymbolicLink() || await realpath(file) !== file || (stat.mode & 0o022) !== 0 || (process.getuid && stat.uid !== process.getuid())) throw new WorktreeError("unsafe", "The managed directory is linked, writable by others, or not owned by this user.");
}

export class WorktreeManager {
  readonly options: WorktreeOptions;
  readonly #git: WorktreeGit;
  readonly #directory: string;
  readonly #stateFile: string;
  readonly #acl: WindowsDirectoryAcl | undefined;
  #state: WorktreeState;
  #tail: Promise<unknown> = Promise.resolve();
  #closed = false;
  #pending = 0;
  get busy(): boolean { return this.#pending > 0; }

  private constructor(options: WorktreeOptions, workspace: string, root: string, acl = process.platform === "win32" ? new WindowsDirectoryAcl() : undefined) {
    this.options = options;
    this.#acl = acl;
    this.#directory = path.join(root, createHash("sha256").update(workspace).digest("hex").slice(0, 32));
    this.#git = new WorktreeGit(workspace, options.readAllowed, this.#directory, this.#acl);
    this.#stateFile = path.join(this.#directory, "state.json");
    this.#state = { version: 1, workspace, settings: DEFAULTS, records: [] };
  }

  /** Overlap Windows PowerShell startup with Core initialization. Only an
   * actual open can take ownership, and it still verifies every directory. */
  static prepareOpen(dataDir: string) {
    let acl = process.platform === "win32" ? new WindowsDirectoryAcl() : undefined;
    const preflight = acl?.preload(dataDir);
    // Startup can stop before open. The original rejection is checked below.
    void preflight?.catch(() => {});
    return {
      async open(options: WorktreeOptions) {
        const pending = acl;
        acl = undefined;
        try {
          await preflight;
          return await WorktreeManager.#open(options, pending);
        }
        catch (error) { pending?.close(); throw error; }
      },
      close() { acl?.close(); acl = undefined; },
    };
  }

  static open(options: WorktreeOptions): Promise<WorktreeManager> {
    return WorktreeManager.#open(options);
  }

  static async #open(options: WorktreeOptions, acl?: WindowsDirectoryAcl): Promise<WorktreeManager> {
    const workspace = await realpath(options.workspace);
    await mkdir(options.dataDir, { recursive: true, mode: 0o700 });
    const data = await realpath(options.dataDir), root = path.join(data, "worktrees");
    const manager = new WorktreeManager(options, workspace, root, acl);
    try {
      await manager.#acl?.verify([data]);
      await directory(root, manager.#acl);
      await directory(manager.#directory, manager.#acl);
      await manager.#mutation(async () => {
        manager.#state.records = manager.#state.records.map(record => ["creating", "merging"].includes(record.status) ? { ...record, status: "failed", error: "Core stopped during a Git operation. The owned resources were retained for review and recovery." } : record);
        await manager.#save();
      });
      return manager;
    } catch (error) {
      await manager.close();
      throw error;
    }
  }

  async #verifyDirectories(): Promise<void> {
    const root = path.dirname(this.#directory);
    if (this.#acl) return this.#acl.verify([path.dirname(root), root, this.#directory]);
    await directory(root);
    await directory(this.#directory);
  }

  /** Check ownership from a worker without opening or modifying the parent registry. */
  static async isOwnedWorkspace(input: Pick<WorktreeOptions, "workspace" | "dataDir">): Promise<boolean> {
    const acl = process.platform === "win32" ? new WindowsDirectoryAcl() : undefined;
    try {
      const data = await realpath(input.dataDir);
      const root = path.join(data, "worktrees");
      const workspace = await realpath(input.workspace);
      const parts = path.relative(root, workspace).split(path.sep);
      if (parts.length !== 2 || !/^[a-f0-9]{32}$/.test(parts[0]!)) return false;
      const namespace = path.join(root, parts[0]!);
      if (acl) await acl.verify([data, root, namespace, workspace]);
      else {
        await assertPrivateDirectory(root);
        await assertPrivateDirectory(namespace);
        await assertPrivateDirectory(workspace);
      }
      const state = JSON.parse(await smallFile(path.join(namespace, "state.json"))) as { workspace?: unknown };
      const parent = state.workspace;
      if (typeof parent !== "string" || !path.isAbsolute(parent) || await realpath(parent) !== parent) return false;
      const manager = new WorktreeManager({ ...input, workspace: parent, readAllowed: file => contained(path.join(parent, ".git"), file) }, parent, root, acl);
      if (manager.#directory !== namespace) return false;
      await manager.#load();
      const record = manager.#state.records.find(item => item.root === workspace && item.ownsDirectory && item.ownsBranch);
      if (!record) return false;
      await manager.#git.metadata(record);
      return true;
    } catch { return false; }
    finally { acl?.close(); }
  }

  #root(record: Pick<WorktreeRecord, "id" | "spec" | "task">): string { return path.join(this.#directory, `${record.spec}-${record.task}-${record.id.slice(3)}`); }

  async #load(): Promise<void> {
    const text = await smallFile(this.#stateFile).catch((error: unknown) => { if (missing(error)) return null; throw error; });
    if (text === null) {
      if ((await readdir(this.#directory)).some(name => name !== "mutation.lock")) throw new WorktreeError("unsafe", "The worktree registry is missing while managed resources still exist. Recovery is required.");
      this.#state = { version: 1, workspace: this.#git.workspace, settings: DEFAULTS, records: [] }; return;
    }
    let state: WorktreeState;
    try { state = JSON.parse(text) as WorktreeState; } catch { throw new WorktreeError("unsafe", "The worktree registry is invalid; existing resources were retained."); }
    if (!state || state.version !== 1 || state.workspace !== this.#git.workspace || !Array.isArray(state.records) || state.records.length > 1000) throw new WorktreeError("unsafe", "The worktree registry has an unsupported identity or version.");
    validateSettings(state.settings);
    const ids = new Set<string>(), branches = new Set<string>();
    for (const record of state.records) {
      const claimsBranch = record?.status !== "merged" || record.root !== null || record.ownsBranch;
      if (!record || !/^wt_[a-f0-9]{32}$/.test(record.id) || ids.has(record.id) || (claimsBranch && branches.has(record.branch)) || !STATUSES.has(record.status) || typeof record.ownsBranch !== "boolean" || typeof record.ownsDirectory !== "boolean" || typeof record.createdAt !== "string" || !Number.isFinite(Date.parse(record.createdAt)) || (record.error !== null && typeof record.error !== "string")) throw new WorktreeError("unsafe", "The worktree registry contains an invalid task record.");
      identity(record.spec); identity(record.task);
      if (record.branch !== `mermaide/${record.spec}/${record.task}` || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(record.base) || (record.root !== null && record.root !== this.#root(record)) || (record.portBase !== null && (!Number.isInteger(record.portBase) || record.portBase < 1024 || record.portBase > 65526))) throw new WorktreeError("unsafe", "The worktree registry contains an unowned path, branch, or port claim.");
      if (!record.environment || typeof record.environment !== "object" || Array.isArray(record.environment) || Object.entries(record.environment).some(([key, value]) => !/^(?:PORT|MERMAIDE_PORT_BASE|MERMAIDE_PORT_[A-Z][A-Z0-9_]{0,49})$/.test(key) || typeof value !== "string" || !/^\d{1,5}$/.test(value) || Number(value) < (record.portBase ?? 65536) || Number(value) >= (record.portBase ?? 0) + 10) || (record.portBase !== null && (record.environment.PORT !== String(record.portBase) || record.environment.MERMAIDE_PORT_BASE !== String(record.portBase)))) throw new WorktreeError("unsafe", "The worktree registry contains an invalid environment allocation.");
      if ((record.root === null) !== (record.portBase === null) || (record.ownsBranch && !record.ownsDirectory) || (["ready", "in_review", "merging"].includes(record.status) && (!record.ownsBranch || !record.ownsDirectory || !record.root))) throw new WorktreeError("unsafe", "The worktree registry has incomplete resource ownership.");
      if (record.merge !== null && (!record.merge || ![record.merge.sourceCommit, record.merge.sourceTree, record.merge.commit, record.merge.destinationHead].every(value => /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value)) || !/^[a-f0-9]{64}$/.test(record.merge.reviewHash) || typeof record.merge.destinationBranch !== "string")) throw new WorktreeError("unsafe", "The worktree merge receipt is invalid.");
      ids.add(record.id); if (claimsBranch) branches.add(record.branch);
    }
    this.#state = state;
  }

  async #save(): Promise<void> {
    await this.#verifyDirectories();
    const temporary = path.join(this.#directory, `state-${randomBytes(12).toString("hex")}.tmp`);
    const handle = await open(temporary, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
    try { await handle.writeFile(JSON.stringify(this.#state)); await handle.sync(); } finally { await handle.close(); }
    try { await rename(temporary, this.#stateFile); } finally { await unlink(temporary).catch((error: unknown) => { if (!missing(error)) throw error; }); }
  }

  async #lock(): Promise<() => Promise<void>> {
    const file = path.join(this.#directory, "mutation.lock"), nonce = randomBytes(16).toString("hex"), deadline = Date.now() + 10_000;
    await this.#verifyDirectories();
    const pending = path.join(path.dirname(this.#directory), `.lock-${path.basename(this.#directory)}-${nonce}.pending`);
    const handle = await open(pending, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
    try {
      try { await handle.writeFile(JSON.stringify({ pid: process.pid, nonce })); await handle.sync(); } finally { await handle.close(); }
      // Linking publishes a complete lock atomically; competing managers never see half-written JSON.
      while (true) {
        await this.#verifyDirectories();
        try {
          await link(pending, file);
          return async () => {
            const current = JSON.parse(await smallFile(file, 4096)) as { nonce?: string };
            if (current.nonce !== nonce) throw new WorktreeError("unsafe", "The worktree lock owner changed.");
            await unlink(file);
          };
        } catch (error: unknown) {
          if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;
          let lock: { pid?: unknown; nonce?: unknown };
          try { lock = JSON.parse(await smallFile(file, 4096)) as typeof lock; } catch (readError: unknown) {
            if (missing(readError)) continue;
            // Releasing a hard link changes ctime during an otherwise valid read.
            // Retry the identity conflict, but never accept malformed or linked metadata.
            if (readError instanceof WorktreeError && readError.code === "conflict") {
              if (Date.now() >= deadline) throw new WorktreeError("conflict", "Another process owns the worktree registry; retry after its operation finishes.");
              await delay(25); continue;
            }
            throw new WorktreeError("unsafe", "The worktree registry lock is invalid.");
          }
          if (!Number.isInteger(lock.pid) || Number(lock.pid) < 1 || typeof lock.nonce !== "string" || !/^[a-f0-9]{32}$/.test(lock.nonce)) throw new WorktreeError("unsafe", "The worktree registry lock has no valid owner.");
          try { process.kill(Number(lock.pid), 0); } catch (probe: unknown) {
            if (probe instanceof Error && "code" in probe && probe.code === "ESRCH") {
              const fresh = await smallFile(file, 4096).catch((readError: unknown) => { if (missing(readError)) return null; throw readError; });
              if (fresh !== null && (JSON.parse(fresh) as { nonce?: string }).nonce === lock.nonce) await unlink(file).catch((readError: unknown) => { if (!missing(readError)) throw readError; });
              continue;
            }
          }
          if (Date.now() >= deadline) throw new WorktreeError("conflict", "Another process owns the worktree registry; retry after its operation finishes.");
          await delay(25);
        }
      }
    } finally { await unlink(pending).catch((error: unknown) => { if (!missing(error)) throw error; }); }
  }

  #mutation<T>(operation: () => Promise<T>): Promise<T> {
    this.#pending++;
    const pending = this.#tail.catch(() => undefined).then(async () => {
      if (this.#closed) throw new WorktreeError("unavailable", "The worktree manager is closed.");
      const release = await this.#lock();
      try { await this.#load(); return await operation(); } finally { await release(); }
    }).finally(() => { this.#pending--; });
    this.#tail = pending; return pending;
  }

  async list(): Promise<readonly WorktreeRecord[]> { return this.#mutation(async () => structuredClone(this.#state.records)); }
  async settings(): Promise<WorktreeSettings> { return this.#mutation(async () => ({ ...this.#state.settings })); }
  async configure(settings: WorktreeSettings): Promise<WorktreeSettings> {
    const validated = validateSettings(settings);
    return this.#mutation(async () => { this.#state.settings = validated; await this.#save(); await this.#drain(); return { ...validated }; });
  }

  #replace(record: WorktreeRecord): void { this.#state.records = this.#state.records.map(current => current.id === record.id ? record : current); }
  #find(id: string): WorktreeRecord {
    const record = this.#state.records.find(current => current.id === id);
    if (!record) throw new WorktreeError("not_found", "The requested worktree task does not belong to this workspace.");
    return record;
  }

  async prepare(input: { readonly spec: string; readonly task: string }): Promise<WorktreeRecord> {
    const spec = identity(input.spec), task = identity(input.task), branch = `mermaide/${spec}/${task}`;
    return this.#mutation(async () => {
      if (this.#state.records.length >= 1000) throw new WorktreeError("conflict", "The worktree registry is full; review and remove retained tasks first.");
      if (this.#state.records.some(record => record.branch === branch && (record.status !== "merged" || record.root !== null || record.ownsBranch)) || await this.#git.branchExists(branch)) throw new WorktreeError("conflict", "This task branch already exists and cannot be adopted or overwritten.");
      portOffsets(await this.options.projectPorts?.() ?? {});
      const record: WorktreeRecord = { id: `wt_${randomBytes(16).toString("hex")}`, spec, task, branch, base: await this.#git.head(), root: null, status: "queued", portBase: null, environment: {}, createdAt: new Date().toISOString(), error: null, ownsBranch: false, ownsDirectory: false, merge: null };
      this.#state.records.push(record); await this.#save(); await this.#drain();
      return structuredClone(this.#find(record.id));
    });
  }

  async #drain(): Promise<void> {
    for (const queued of this.#state.records.filter(record => record.status === "queued")) {
      if (this.#state.records.filter(record => ["ready", "creating"].includes(record.status)).length >= this.#state.settings.concurrency) return;
      let record = queued;
      try {
        const ports = await allocatePorts(this.#state.settings, this.#state.records, portOffsets(await this.options.projectPorts?.() ?? {}));
        record = { ...record, ...ports, root: this.#root(record), status: "creating" };
        this.#replace(record); await this.#save();
        await mkdir(record.root!, { mode: 0o700 });
        await this.#acl?.verify([record.root!]);
        record = { ...record, ownsDirectory: true }; this.#replace(record); await this.#save();
        // A branch can appear while the task waits. Older Git treats a dangling symbolic ref
        // as absent even when update-ref uses --no-deref and expects the zero OID.
        if (await this.#git.branchExists(record.branch)) throw new WorktreeError("conflict", "This task branch already exists and cannot be adopted or overwritten.");
        await this.#git.run(["update-ref", "--no-deref", `refs/heads/${record.branch}`, record.base, "0".repeat(record.base.length)]);
        record = { ...record, ownsBranch: true }; this.#replace(record); await this.#save();
        await this.#git.run(["worktree", "add", "--", record.root!, record.branch]);
        await this.#git.owned(record);
        this.#replace({ ...record, status: "ready" }); await this.#save();
      } catch (error: unknown) {
        this.#replace({ ...record, status: "failed", error: error instanceof WorktreeError ? error.message : "Worktree preparation failed. Any owned resources were retained for recovery." });
        await this.#save();
      }
    }
  }

  async complete(id: string): Promise<WorktreeRecord> {
    return this.#mutation(async () => {
      const record = this.#find(id);
      const recovering = record.status === "failed" && record.root !== null && record.ownsBranch && record.ownsDirectory;
      if (record.status !== "ready" && !recovering) throw new WorktreeError("conflict", "Only a ready or recoverable owned task can enter review.");
      await this.#git.admit(); await this.#git.owned(record);
      if (recovering && record.merge) {
        const applied = await this.#git.run(["merge-base", "--is-ancestor", record.merge.commit, `refs/heads/${record.merge.destinationBranch}`], undefined, { expectedCodes: [1] });
        if (applied.code === 0) {
          this.#replace({ ...record, status: "merged", error: "The earlier reviewed merge is already committed; source resources were retained for cleanup review." });
          await this.#save(); await this.#drain(); return structuredClone(this.#find(id));
        }
      }
      this.#replace({ ...record, status: "in_review", merge: null, error: null }); await this.#save(); await this.#drain();
      return structuredClone(this.#find(id));
    });
  }

  #capture(record: WorktreeRecord, publishObjects = false): Promise<CapturedWorktreeReview> {
    return captureReview({ git: this.#git, record, records: this.#state.records, directory: this.#directory, readAllowed: this.options.readAllowed, publishObjects });
  }

  async review(id: string): Promise<WorktreeReview> {
    return this.#mutation(async () => {
      const captured = await this.#capture(this.#find(id));
      try { return captured.review; } finally { await captured.dispose(); }
    });
  }

  async #inUse(record: WorktreeRecord): Promise<boolean> {
    if (!record.root || !this.options.inUse) return false;
    try { return await this.options.inUse(record.root); } catch { return true; }
  }

  async #idle(record: WorktreeRecord): Promise<(() => Promise<void>) | undefined> {
    if (!record.root || await this.#inUse(record)) return undefined;
    if (!this.options.acquireIdle) return async () => {};
    try {
      const release = await this.options.acquireIdle(record.root);
      return typeof release === "function" ? async () => { await release(); } : undefined;
    } catch { return undefined; }
  }

  async #cleanup(record: WorktreeRecord): Promise<{ readonly record: WorktreeRecord; readonly reason: string | null }> {
    const kept = (reason: string) => ({ record: { ...record, error: reason }, reason });
    if (!record.root || !record.merge || !record.ownsDirectory || !record.ownsBranch) return kept("The task does not have an owned merged worktree to remove.");
    if (await this.#inUse(record)) return kept("The worktree has an active Core or worker and was retained.");
    if (await this.#git.head(record) !== record.merge.sourceCommit) return kept("The task branch has unmerged commits and was retained.");
    const ancestor = await this.#git.run(["merge-base", "--is-ancestor", record.merge.commit, `refs/heads/${record.merge.destinationBranch}`], undefined, { expectedCodes: [1] });
    if (ancestor.code !== 0) return kept("The destination no longer contains the reviewed merge; the task was retained.");
    const indexFlags = (await this.#git.run(["ls-files", "-v", "-z"], record)).stdout.split("\0").filter(Boolean);
    if (indexFlags.some(entry => entry[0] !== "H")) return kept("The worktree has special index flags and was retained.");
    const dirty = (await this.#git.run(["status", "--porcelain=v1", "-z", "--untracked-files=all", "--ignored=matching", "--no-renames"], record)).stdout;
    if (dirty) return kept(dirty.split("\0").some(entry => entry.startsWith("!! ")) ? "The worktree contains ignored files and was retained." : "The worktree contains extra, untracked, or uncommitted files and was retained.");
    const worktrees = (await this.#git.run(["worktree", "list", "--porcelain", "-z"])).stdout.split("\0");
    if (worktrees.filter(entry => entry === `branch refs/heads/${record.branch}`).length !== 1) return kept("Another worktree uses the task branch; its resources were retained.");
    await this.#git.owned(record);
    try { await this.#git.run(["worktree", "remove", "--", record.root]); }
    catch { return kept("Git kept the worktree because its state could not be removed safely."); }
    let reason: string | null = null;
    try { await this.#git.deleteBranch(record.branch, record.merge.sourceCommit); }
    catch { reason = "The worktree was removed; its changed branch was retained."; }
    return { record: { ...record, root: null, portBase: null, environment: {}, ownsBranch: false, ownsDirectory: false, error: reason }, reason };
  }

  async merge(id: string, input: { readonly reviewHash: string; readonly mode: "merge" | "squash"; readonly keep: boolean }): Promise<WorktreeMergeResult> {
    if (!/^[a-f0-9]{64}$/.test(input.reviewHash) || !["merge", "squash"].includes(input.mode) || typeof input.keep !== "boolean") throw new WorktreeError("invalid_input", "The merge requires an exact review, merge mode, and keep choice.");
    return this.#mutation(async () => {
      const record = this.#find(id);
      if (record.status !== "in_review") throw new WorktreeError("conflict", "Only a task in review can be merged.");
      const reviewed = await this.#capture(record);
      try {
        if (reviewed.review.reviewHash !== input.reviewHash) throw new WorktreeError("conflict", "The review is stale; review the changed task or destination again.");
        if (!reviewed.review.canMerge) throw new WorktreeError("conflict", reviewed.review.problems.join(" "));
      } finally { await reviewed.dispose(); }
      const capture = await this.#capture(record, true); let retainRecovery = false;
      try {
        if (capture.review.reviewHash !== input.reviewHash) throw new WorktreeError("conflict", "The task or destination changed after review.");
        const receipt = await mergeReceipt(this.#git, record, capture, input.mode);
        this.#replace({ ...record, status: "merging", merge: receipt }); await this.#save();
        try {
          await mergeDestination(this.#git, capture, receipt, async () => {
            const current = await this.#capture(record);
            try { if (current.review.reviewHash !== input.reviewHash) throw new WorktreeError("conflict", "The task or destination changed since review."); }
            finally { await current.dispose(); }
          });
        } catch (error: unknown) {
          if (await this.#git.head().catch(() => "") !== receipt.commit) {
            retainRecovery = true;
            this.#replace({ ...record, status: "failed", merge: receipt, error: "The Git merge needs review and recovery. Its task, files, and private review/index backups were retained." }); await this.#save();
            throw error;
          }
        }
        let merged: WorktreeRecord = { ...record, status: "merged", merge: receipt, error: null };
        this.#replace(merged); await this.#save();
        let reason: string | null = null;
        const release = await this.#idle(record);
        if (!release) reason = "The worktree has an active Core or worker, or idle ownership is unavailable; its branch and index were retained.";
        else try {
          try { await alignSource(this.#git, record, capture); }
          catch { reason = "The merge succeeded; changed task state or Git ownership prevented source alignment, so the worktree was retained."; }
          if (!input.keep && reason === null) { const cleaned = await this.#cleanup(merged); merged = cleaned.record; reason = cleaned.reason; }
        } finally { await release(); }
        if (reason) merged = { ...merged, error: reason };
        this.#replace(merged); await this.#save(); await this.#drain();
        return { commit: receipt.commit, retained: merged.root !== null, cleanupReason: reason };
      } finally { if (!retainRecovery) await capture.dispose(); }
    });
  }

  async remove(id: string, input: { readonly reviewHash?: string } = {}): Promise<{ readonly removed: boolean; readonly reason: string | null }> {
    return this.#mutation(async () => {
      let record = this.#find(id);
      if (["queued", "failed", "merged"].includes(record.status) && !record.root && !record.ownsBranch && !record.ownsDirectory) {
        this.#state.records = this.#state.records.filter(value => value.id !== id); await this.#save(); await this.#drain(); return { removed: true, reason: null };
      }
      if (record.status !== "merged" || !record.merge || !input.reviewHash) throw new WorktreeError("conflict", "Unmerged task resources cannot be discarded; merge and review them first.");
      const capture = await this.#capture(record);
      try {
        if (capture.review.reviewHash !== input.reviewHash) throw new WorktreeError("conflict", "The cleanup review is stale; task state changed.");
        if (capture.review.taskTree !== record.merge.sourceTree) throw new WorktreeError("conflict", "The task has unmerged changes; its worktree was retained.");
        const release = await this.#idle(record);
        if (!release) throw new WorktreeError("conflict", "The worktree is in use by a Core or worker, or idle ownership could not be acquired.");
        try {
          if (capture.review.sourceHead !== record.merge.sourceCommit) {
            const parent = (await this.#git.run(["rev-parse", `${record.merge.sourceCommit}^`])).stdout.trim();
            if (parent !== capture.review.sourceHead) throw new WorktreeError("conflict", "The task has unmerged commits and cannot be removed.");
            await alignSource(this.#git, record, { ...capture, sourceCommit: record.merge.sourceCommit });
          }
          const cleaned = await this.#cleanup(record); record = cleaned.record;
          this.#replace(record); await this.#save(); await this.#drain();
          return { removed: record.root === null, reason: cleaned.reason };
        } finally { await release(); }
      } finally { await capture.dispose(); }
    });
  }

  async close(): Promise<void> {
    await this.#tail.catch(() => undefined);
    this.#closed = true;
    this.#acl?.close();
  }
}
