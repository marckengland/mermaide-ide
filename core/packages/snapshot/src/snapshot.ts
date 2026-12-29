// Copyright (c) 2025 opencode
// SPDX-License-Identifier: MIT
// Ported from: sst/opencode@b471c2b4495747353af768fbf2e0790c9d820ce2 packages/opencode/src/snapshot/index.ts
//
// Modified by the Mermaide contributors:
// - Plain async TypeScript over `node:child_process` instead of Effect services. One Snapshot
//   serves one workspace (the worktree) and its shadow git dir, which lives under the Core's data
//   directory, never in the workspace. A per-git-dir lock replaces the Effect semaphore.
// - Works without a git repository in the workspace: ignore checks run against the shadow repo
//   (the workspace's `.gitignore` files, the user's `info/exclude` copied in, and global excludes)
//   instead of the workspace's own `.git`, which is never written to or pointed at.
// - `seed()` is left out: sharing the user's object database through alternates would let the
//   user's `git gc` prune objects a checkpoint needs.
// - Git's own environment (`GIT_DIR`, `GIT_INDEX_FILE`, ...) is removed from the child's, so a
//   Core started from a git hook can't be steered at the user's repository. `git init` uses no
//   template, so no hook samples or user templates are copied in.
// - `track()` throws a SnapshotError when git fails (opencode logs and returns undefined): a
//   turn must not edit files it can't undo (design: "Snapshot fails"). `restore()` throws too, and
//   `revert()` reports the files it couldn't restore. Paths outside the worktree are refused.
// - Name lists use `-z`, and the large-file check uses lstat, so a symlink to a big file is kept.
// - `diffFull` takes each file's patch from git (3 lines of context) instead of the `diff`
//   package's full-context patch.
// - New: `show` (a file's bytes and mode in a snapshot, for hunk review) and `excluded` (files a
//   snapshot can't stand for, which review and rewind must leave alone instead of deleting).
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { lstat, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { isInside, pathBelow } from "@mermaide/policy";

/** Unreachable snapshot objects older than this are pruned (design: snapshots are kept 7 days). */
const PRUNE = "7.days";
/** Untracked files larger than this aren't snapshotted. */
export const LARGE_FILE_LIMIT = 2 * 1024 * 1024;
const core = ["-c", "core.longpaths=true", "-c", "core.symlinks=true"];
const cfg = ["-c", "core.autocrlf=false", ...core];
const quote = [...cfg, "-c", "core.quotepath=false"];

/** Files changed since a snapshot, as absolute paths with forward slashes. */
export interface Patch {
  readonly hash: string;
  readonly files: readonly string[];
}

export interface FileDiff {
  /** Worktree-relative, with forward slashes. */
  readonly file: string;
  readonly status: "added" | "deleted" | "modified";
  readonly binary: boolean;
  readonly additions: number;
  readonly deletions: number;
  /** The file's unified diff; empty for binary files. */
  readonly patch: string;
}

export type SnapshotLog = (level: "info" | "warn" | "error", message: string, data?: Record<string, unknown>) => void;

export interface SnapshotOptions {
  /** The workspace root. */
  readonly worktree: string;
  /** The shadow repository, outside the workspace. */
  readonly gitdir: string;
  /** The git binary (default `git` on PATH). */
  readonly git?: string;
  readonly largeFileLimit?: number;
  /** Current database roots. Background GC must not expire a restorable tree. */
  readonly retainedTrees?: () => readonly string[];
  readonly log?: SnapshotLog;
}

export class SnapshotError extends Error {
  override readonly name = "SnapshotError";
  readonly stderr: string;
  constructor(message: string, stderr = "") {
    super(stderr.trim() ? `${message}: ${stderr.trim().split("\n").slice(-3).join(" ")}` : message);
    this.stderr = stderr;
  }
}

interface GitResult {
  readonly code: number;
  readonly stdout: Buffer;
  readonly text: string;
  readonly stderr: string;
}

/** Variables that would point git at another repository, index, or object store, or run external programs. */
const STEERING_ENV = /^GIT_(DIR|WORK_TREE|INDEX_FILE|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|NAMESPACE|COMMON_DIR|PREFIX|EXTERNAL_DIFF|DIFF_OPTS|CONFIG_PARAMETERS|CONFIG_COUNT|CONFIG_KEY_\d+|CONFIG_VALUE_\d+|EDITOR|PAGER|SEQUENCE_EDITOR)$/;

function gitEnv(extra: Record<string, string> = {}, readGlobalConfig = false): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) if (!STEERING_ENV.test(key)) env[key] = value;
  if (readGlobalConfig) return { ...env, ...extra, GIT_TERMINAL_PROMPT: "0" };
  const empty = process.platform === "win32" ? "NUL" : "/dev/null";
  return { ...env, ...extra, GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_SYSTEM: empty, GIT_CONFIG_GLOBAL: empty };
}

function runGit(git: string, args: readonly string[], options: { readonly cwd: string; readonly stdin?: string; readonly env?: Record<string, string>; readonly readGlobalConfig?: boolean; readonly signal?: AbortSignal }): Promise<GitResult> {
  return new Promise((resolve) => {
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let settled = false;
    const finish = (result: GitResult) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    let child;
    try {
      child = spawn(git, args, { cwd: options.cwd, env: gitEnv(options.env, options.readGlobalConfig), stdio: ["pipe", "pipe", "pipe"], windowsHide: true, ...(options.signal ? { signal: options.signal } : {}) });
    } catch (error) {
      finish({ code: -1, stdout: Buffer.alloc(0), text: "", stderr: error instanceof Error ? error.message : String(error) });
      return;
    }
    child.stdout.on("data", (chunk: Buffer) => out.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => err.push(chunk));
    child.on("error", (error) => finish({ code: -1, stdout: Buffer.alloc(0), text: "", stderr: error.message }));
    child.on("close", (code) => {
      const stdout = Buffer.concat(out);
      finish({ code: code ?? -1, stdout, text: stdout.toString("utf8"), stderr: Buffer.concat(err).toString("utf8") });
    });
    child.stdin.on("error", () => undefined);
    child.stdin.end(options.stdin ?? "");
  });
}

/** Whether git can run, and its version. */
export async function probeGit(git = "git", signal?: AbortSignal): Promise<{ readonly ok: true; readonly version: string } | { readonly ok: false; readonly message: string }> {
  const result = await runGit(git, ["--version"], { cwd: process.cwd(), ...(signal ? { signal } : {}) });
  if (result.code === 0) return { ok: true, version: result.text.trim() };
  return { ok: false, message: result.stderr.trim() || `${git} exited with ${result.code}` };
}

/** One lock per shadow repository, so two Snapshots on the same git dir never interleave. */
const locks = new Map<string, Promise<void>>();
function withLock<T>(key: string, run: () => Promise<T>): Promise<T> {
  const previous = locks.get(key) ?? Promise.resolve();
  const next = previous.then(run);
  const tail = next.then(
    () => undefined,
    () => undefined,
  );
  locks.set(key, tail);
  void tail.then(() => {
    if (locks.get(key) === tail) locks.delete(key);
  });
  return next;
}

const exists = async (file: string): Promise<boolean> => {
  try {
    await lstat(file);
    return true;
  } catch {
    return false;
  }
};

const nulSplit = (text: string): string[] => text.split("\0").filter(Boolean);
const encodeNulTerminatedPaths = (files: readonly string[]) => files.join("\0") + "\0";
const encodeTopLevelLiteralPathspecs = (files: readonly string[]) => encodeNulTerminatedPaths(files.map((file) => `:(top,literal)${file}`));
const literal = (file: string) => `:(top,literal)${file}`;
const HASH = /^[0-9a-f]{40}([0-9a-f]{24})?$/;

/**
 * Checkpoints of one workspace in a shadow git repository (R11.1): `--git-dir` under the Core's
 * data directory and `--work-tree` set to the workspace, so the user's own `.git`, history, and
 * hooks are never touched. A snapshot is a tree hash from `write-tree`: no commits, no refs.
 */
export class Snapshot {
  readonly worktree: string;
  readonly gitdir: string;
  readonly #git: string;
  readonly #limit: number;
  readonly #retainedTrees: (() => readonly string[]) | undefined;
  readonly #log: SnapshotLog;

  constructor(options: SnapshotOptions) {
    this.worktree = path.resolve(options.worktree);
    this.gitdir = path.resolve(options.gitdir);
    if (isInside(this.worktree, this.gitdir)) throw new Error("The snapshot repository must live outside the workspace");
    this.#git = options.git ?? "git";
    this.#limit = options.largeFileLimit ?? LARGE_FILE_LIMIT;
    this.#retainedTrees = options.retainedTrees;
    this.#log = options.log ?? (() => undefined);
  }

  #args(cmd: readonly string[]): string[] {
    return ["--git-dir", this.gitdir, "--work-tree", this.worktree, ...cmd];
  }

  #run(cmd: readonly string[], options: { readonly cwd?: string; readonly stdin?: string; readonly env?: Record<string, string> } = {}): Promise<GitResult> {
    return runGit(this.#git, ["-c", `core.hooksPath=${process.platform === "win32" ? "NUL" : "/dev/null"}`, "-c", "core.fsmonitor=false", ...cmd], { cwd: options.cwd ?? this.worktree, ...(options.stdin === undefined ? {} : { stdin: options.stdin }), ...(options.env ? { env: options.env } : {}) });
  }

  #locked<T>(run: () => Promise<T>): Promise<T> {
    return withLock(this.gitdir, run);
  }

  /** Worktree-relative path with forward slashes, or undefined for a path outside the worktree. */
  #relative(file: string): string | undefined {
    const rel = pathBelow(this.worktree, path.resolve(this.worktree, file));
    return rel === "" ? undefined : rel;
  }

  async #ignore(files: readonly string[], strict = false): Promise<Set<string>> {
    if (!files.length) return new Set<string>();
    // check-ignore treats a leading colon as pathspec magic but accepts and echoes a protective ./ prefix.
    const checkIgnorePaths = files.map((item) => (item.startsWith(":") ? `./${item}` : item));
    const check = await this.#run([...quote, ...this.#args(["check-ignore", "--no-index", "--stdin", "-z"])], { stdin: encodeNulTerminatedPaths(checkIgnorePaths) });
    if (check.code !== 0 && check.code !== 1) {
      if (strict) throw new SnapshotError("git couldn't check snapshot ignore rules", check.stderr);
      return new Set<string>();
    }
    return new Set(nulSplit(check.text).map((item) => (item.startsWith("./:") ? item.slice(2) : item)));
  }

  async #drop(files: readonly string[], strict = false): Promise<void> {
    if (!files.length) return;
    const result = await this.#run([...cfg, ...this.#args(["rm", "--cached", "-f", "--ignore-unmatch", "--quiet", "--pathspec-from-file=-", "--pathspec-file-nul"])], { stdin: encodeTopLevelLiteralPathspecs(files) });
    if (strict && result.code !== 0) throw new SnapshotError("git couldn't remove ignored snapshot files", result.stderr);
  }

  async #stage(files: readonly string[]): Promise<boolean> {
    if (!files.length) return true;
    const result = await this.#run([...cfg, ...this.#args(["add", "--all", "--sparse", "--pathspec-from-file=-", "--pathspec-file-nul"])], { stdin: encodeTopLevelLiteralPathspecs(files) });
    if (result.code === 0) return true;
    this.#log("warn", "failed to add snapshot files", { exitCode: result.code, stderr: result.stderr });
    return false;
  }

  /** The user's `info/exclude`, when the workspace is in a git repository. Read, never written. */
  async #excludes(): Promise<string | undefined> {
    const result = await this.#run(["rev-parse", "--path-format=absolute", "--git-path", "info/exclude"]);
    const file = result.code === 0 ? result.text.trim() : "";
    if (!file || !(await exists(file))) return undefined;
    return file;
  }

  async #sync(list: readonly string[] = []): Promise<void> {
    const file = await this.#excludes();
    const target = path.join(this.gitdir, "info", "exclude");
    // Read only the user's ignore-file location; executable global Git settings stay disabled.
    const global = await runGit(this.#git, ["config", "--global", "--path", "--get", "core.excludesFile"], { cwd: this.worktree, readGlobalConfig: true });
    const globalFile = global.code === 0 ? global.text.trim() : "";
    const globalText = globalFile ? await readFile(globalFile, "utf8").catch(() => "") : "";
    const text = [globalText.trimEnd(), file ? (await readFile(file, "utf8").catch(() => "")).trimEnd() : "", ...list.map((item) => `/${item.replaceAll("\\", "/")}`)].filter(Boolean).join("\n");
    await mkdir(path.join(this.gitdir, "info"), { recursive: true });
    await writeFile(target, text ? `${text}\n` : "");
  }

  /** Files larger than the limit among `files` (worktree-relative). */
  async #large(files: readonly string[]): Promise<Set<string>> {
    const large = new Set<string>();
    for (let index = 0; index < files.length; index += 8) {
      const batch = files.slice(index, index + 8);
      const sizes = await Promise.all(batch.map((item) => lstat(path.join(this.worktree, item)).catch(() => undefined)));
      sizes.forEach((info, at) => {
        const item = batch[at];
        if (item !== undefined && info?.isFile() && info.size > this.#limit) large.add(item);
      });
    }
    return large;
  }

  /** Stage everything changed or new in the worktree, minus ignored and large new files. Returns false when git failed. */
  async #add(strict = false): Promise<boolean> {
    await this.#sync();
    const [diff, other] = await Promise.all([
      this.#run([...quote, ...this.#args(["diff-files", "--name-only", "-z", "--", "."])]),
      this.#run([...quote, ...this.#args(["ls-files", "--full-name", "--others", "--exclude-standard", "-z", "--", "."])]),
    ]);
    if (diff.code !== 0 || other.code !== 0) {
      this.#log("warn", "failed to list snapshot files", { diffCode: diff.code, diffStderr: diff.stderr, otherCode: other.code, otherStderr: other.stderr });
      throw new SnapshotError("git couldn't list the workspace's files", diff.code !== 0 ? diff.stderr : other.stderr);
    }
    const tracked = nulSplit(diff.text);
    const untracked = nulSplit(other.text);
    const all = Array.from(new Set([...tracked, ...untracked]));
    if (!all.length) return true;

    // Resolve ignore rules against the exact candidate set.
    // --no-index keeps this pattern-based even when a path is already tracked.
    const ignored = await this.#ignore(all, strict);
    // Remove newly-ignored files from snapshot index to prevent re-adding
    if (ignored.size > 0) {
      this.#log("info", "removing gitignored files from snapshot", { count: ignored.size });
      await this.#drop(Array.from(ignored), strict);
    }
    const allow = all.filter((item) => !ignored.has(item));
    if (!allow.length) return true;

    const large = await this.#large(allow);
    const block = new Set(untracked.filter((item) => large.has(item)));
    await this.#sync(Array.from(block));
    // Stage only the allowed candidate paths so snapshot updates stay scoped.
    return this.#stage(allow.filter((item) => !block.has(item)));
  }

  async #init(): Promise<void> {
    await mkdir(this.gitdir, { recursive: true });
    await mkdir(path.join(this.gitdir, "refs", "heads"), { recursive: true });
    await mkdir(path.join(this.gitdir, "objects", "pack"), { recursive: true });
    if (existsSync(path.join(this.gitdir, "HEAD"))) return;
    const init = await this.#run(["-c", "init.defaultBranch=snapshot", "init", "--quiet", "--template="], { env: { GIT_DIR: this.gitdir, GIT_WORK_TREE: this.worktree } });
    if (init.code !== 0) throw new SnapshotError("git couldn't create the checkpoint repository", init.stderr);
    const settings: [string, string][] = [
      ["core.autocrlf", "false"],
      ["core.longpaths", "true"],
      ["core.symlinks", "true"],
      ["core.fsmonitor", "false"],
      // Tuning for very large worktrees so the first add stays bounded.
      ["feature.manyFiles", "true"],
      ["index.version", "4"],
      ["index.threads", "true"],
      ["core.untrackedCache", "true"],
      // Nothing here is ever committed; keep git from collecting garbage in the middle of a turn.
      ["gc.auto", "0"],
    ];
    for (const [key, value] of settings) {
      const set = await this.#run(["--git-dir", this.gitdir, "config", key, value]);
      if (set.code !== 0) throw new SnapshotError(`git couldn't configure the checkpoint repository (${key})`, set.stderr);
    }
    this.#log("info", "initialized", { gitdir: this.gitdir });
  }

  /** Prune snapshot objects older than 7 days. */
  cleanup(): Promise<void> {
    return this.#locked(async () => {
      if (!existsSync(path.join(this.gitdir, "HEAD"))) return;
      await this.#init();
      const trees = [...new Set(this.#retainedTrees?.() ?? [])];
      if (trees.some(tree => !HASH.test(tree))) throw new SnapshotError("Checkpoint roots could not be verified before garbage collection");
      for (const tree of trees) {
        const kept = await this.#run(this.#args(["update-ref", `refs/mermaide/retention/${tree}`, tree]));
        if (kept.code !== 0) throw new SnapshotError("A restorable checkpoint could not be protected", kept.stderr);
      }
      const result = await this.#run(this.#args(["gc", "--quiet", `--prune=${PRUNE}`]));
      if (result.code !== 0) {
        this.#log("warn", "cleanup failed", { exitCode: result.code, stderr: result.stderr });
        return;
      }
      this.#log("info", "cleanup", { prune: PRUNE });
    });
  }

  /** Snapshot the workspace as it is now. Throws a SnapshotError when git can't. */
  track(options: { readonly strict?: boolean } = {}): Promise<string> {
    return this.#locked(async () => {
      await this.#init();
      if (!(await this.#add(options.strict))) throw new SnapshotError("git couldn't stage the workspace's files");
      const result = await this.#run(this.#args(["write-tree"]));
      const hash = result.text.trim();
      if (result.code !== 0 || !HASH.test(hash)) throw new SnapshotError("git couldn't write the checkpoint", result.stderr);
      this.#log("info", "tracking", { hash, git: this.gitdir });
      return hash;
    });
  }

  /** Before importing staged files, refuse if any target would be invisible to Changes. */
  assertVisibleAdditions(names: readonly string[]): Promise<void> {
    return this.#locked(async () => {
      if (names.some(name => !name || this.#relative(name) !== name)) throw new SnapshotError("invalid staged path");
      await this.#sync();
      if ((await this.#ignore(names, true)).size) throw new SnapshotError("ignored staged path");
    });
  }

  /** Strict, workspace-relative shell comparison. List paths without staging command output. */
  changedPaths(hash: string): Promise<string[]> {
    return this.#locked(async () => {
      if (!HASH.test(hash)) throw new SnapshotError("invalid shell checkpoint");
      await this.#sync();
      // Include both sides of a rename. A plain diff would omit new untracked files.
      const [diff, other] = await Promise.all([
        this.#run([...quote, ...this.#args(["diff", "--no-ext-diff", "--no-textconv", "--no-renames", "--name-only", "-z", hash, "--", "."])]),
        this.#run([...quote, ...this.#args(["ls-files", "--full-name", "--others", "--exclude-standard", "-z", "--", "."])]),
      ]);
      for (const result of [diff, other]) {
        if (result.code !== 0 || result.stderr.trim()) throw new SnapshotError("git couldn't reconcile the workspace's edits", result.stderr);
      }
      const untracked = nulSplit(other.text);
      const large = await this.#large(untracked);
      const files = [...new Set([...nulSplit(diff.text), ...untracked.filter((item) => !large.has(item))])];
      const ignored = await this.#ignore(files, true);
      return files.filter((item) => !ignored.has(item)).sort();
    });
  }

  /** The files that changed since `hash`. */
  patch(hash: string): Promise<Patch> {
    return this.#locked(async () => {
      await this.#add().catch(() => false);
      const result = await this.#run([...quote, ...this.#args(["diff", "--cached", "--no-ext-diff", "--name-only", "-z", hash, "--", "."])]);
      if (result.code !== 0) {
        this.#log("warn", "failed to get diff", { hash, exitCode: result.code });
        return { hash, files: [] };
      }
      const files = nulSplit(result.text);
      // Hide ignored-file removals from the user-facing patch output.
      const ignored = await this.#ignore(files);
      return { hash, files: files.filter((item) => !ignored.has(item)).map((x) => path.join(this.worktree, x).replaceAll("\\", "/")) };
    });
  }

  /** Put every file of the snapshot back (files added since stay). Throws when git fails. */
  restore(snapshot: string): Promise<void> {
    return this.#locked(async () => {
      this.#log("info", "restore", { commit: snapshot });
      const result = await this.#run([...core, ...this.#args(["read-tree", snapshot])]);
      if (result.code !== 0) throw new SnapshotError("git couldn't read the checkpoint", result.stderr);
      const checkout = await this.#run([...core, ...this.#args(["checkout-index", "-a", "-f"])]);
      if (checkout.code !== 0) throw new SnapshotError("git couldn't restore the checkpoint", checkout.stderr);
    });
  }

  /**
   * Put the listed files back as they were in their patch's snapshot; a file that wasn't in it is
   * deleted. When a file is listed twice, the first patch wins. Returns the files it couldn't restore.
   */
  revert(patches: readonly Patch[]): Promise<{ readonly failed: readonly string[] }> {
    return this.#locked(async () => {
      const failed: string[] = [];
      const ops: { hash: string; file: string; rel: string }[] = [];
      const seen = new Set<string>();
      for (const item of patches) {
        for (const file of item.files) {
          const rel = this.#relative(file);
          if (rel === undefined) {
            this.#log("warn", "refusing to revert a file outside the workspace", { file });
            failed.push(file);
            continue;
          }
          const absolute = path.join(this.worktree, rel);
          if (seen.has(absolute)) continue;
          seen.add(absolute);
          ops.push({ hash: item.hash, file: absolute, rel });
        }
      }

      const remove = (file: string) => rm(file, { recursive: true, force: true }).catch(() => undefined);
      const single = async (op: (typeof ops)[number]) => {
        this.#log("info", "reverting", { file: op.file, hash: op.hash });
        const result = await this.#run([...core, ...this.#args(["checkout", op.hash, "--", literal(op.rel)])]);
        if (result.code === 0) return;
        const tree = await this.#run([...core, ...this.#args(["ls-tree", op.hash, "--", literal(op.rel)])]);
        if (tree.code === 0 && tree.text.trim()) {
          this.#log("info", "file existed in snapshot but checkout failed, keeping", { file: op.file, hash: op.hash });
          failed.push(op.file);
          return;
        }
        this.#log("info", "file did not exist in snapshot, deleting", { file: op.file, hash: op.hash });
        await remove(op.file);
      };

      const clash = (a: string, b: string) => a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);

      for (let i = 0; i < ops.length; ) {
        const first = ops[i];
        if (!first) break;
        const run = [first];
        let j = i + 1;
        // Only batch adjacent files when their paths cannot affect each other.
        while (j < ops.length && run.length < 100) {
          const next = ops[j];
          if (!next || next.hash !== first.hash) break;
          if (run.some((item) => clash(item.rel, next.rel))) break;
          run.push(next);
          j += 1;
        }

        if (run.length === 1) {
          await single(first);
          i = j;
          continue;
        }

        const tree = await this.#run([...core, ...this.#args(["ls-tree", "-z", "--name-only", first.hash, "--", ...run.map((item) => literal(item.rel))])]);
        if (tree.code !== 0) {
          this.#log("info", "batched ls-tree failed, falling back to single-file revert", { hash: first.hash, files: run.length });
          for (const op of run) await single(op);
          i = j;
          continue;
        }

        const have = new Set(nulSplit(tree.text));
        const list = run.filter((item) => have.has(item.rel));
        if (list.length) {
          this.#log("info", "reverting", { hash: first.hash, files: list.length });
          const result = await this.#run([...core, ...this.#args(["checkout", first.hash, "--", ...list.map((item) => literal(item.rel))])]);
          if (result.code !== 0) {
            this.#log("info", "batched checkout failed, falling back to single-file revert", { hash: first.hash, files: list.length });
            for (const op of run) await single(op);
            i = j;
            continue;
          }
        }

        for (const op of run) {
          if (have.has(op.rel)) continue;
          this.#log("info", "file did not exist in snapshot, deleting", { file: op.file, hash: op.hash });
          await remove(op.file);
        }

        i = j;
      }
      return { failed };
    });
  }

  /** The unified diff from `hash` to the workspace now. */
  diff(hash: string): Promise<string> {
    return this.#locked(async () => {
      await this.#add().catch(() => false);
      const result = await this.#run([...quote, ...this.#args(["diff", "--cached", "--no-ext-diff", hash, "--", "."])]);
      if (result.code !== 0) {
        this.#log("warn", "failed to get diff", { hash, exitCode: result.code, stderr: result.stderr });
        return "";
      }
      return result.text.trim();
    });
  }

  /** Per-file changes between two snapshots, in git's order. Ignored files are left out. */
  diffFull(from: string, to: string): Promise<FileDiff[]> {
    return this.#locked(async () => {
      type Row = { file: string; status: "added" | "deleted" | "modified"; binary: boolean; additions: number; deletions: number };
      const status = new Map<string, Row["status"]>();
      const statuses = await this.#run([...quote, ...this.#args(["diff", "--no-ext-diff", "--name-status", "--no-renames", "-z", from, to, "--", "."])]);
      const fields = nulSplit(statuses.text);
      for (let i = 0; i + 1 < fields.length; i += 2) {
        const code = fields[i] ?? "";
        const file = fields[i + 1] ?? "";
        status.set(file, code.startsWith("A") ? "added" : code.startsWith("D") ? "deleted" : "modified");
      }
      const numstat = await this.#run([...quote, ...this.#args(["diff", "--no-ext-diff", "--no-renames", "--numstat", "-z", from, to, "--", "."])]);
      const rows: Row[] = nulSplit(numstat.text).flatMap((line) => {
        const [adds, dels, file] = line.split("\t");
        if (!file) return [];
        const binary = adds === "-" && dels === "-";
        const additions = binary ? 0 : Number.parseInt(adds ?? "", 10);
        const deletions = binary ? 0 : Number.parseInt(dels ?? "", 10);
        return [{ file, status: status.get(file) ?? "modified", binary, additions: Number.isFinite(additions) ? additions : 0, deletions: Number.isFinite(deletions) ? deletions : 0 }];
      });

      // Hide ignored-file removals from the user-facing diff output.
      const ignored = await this.#ignore(rows.map((r) => r.file));
      const shown = rows.filter((r) => !ignored.has(r.file));

      const result: FileDiff[] = [];
      const step = 100;
      for (let i = 0; i < shown.length; i += step) {
        const run = shown.slice(i, i + step);
        const text = run.filter((row) => !row.binary);
        const patches = new Map<string, string>();
        if (text.length > 0) {
          const out = await this.#run([...quote, ...this.#args(["diff", "--no-ext-diff", "--no-renames", "--src-prefix=a/", "--dst-prefix=b/", from, to, "--", ...text.map((row) => literal(row.file))])]);
          // Git prints the files in the same order as --numstat; one "diff --git" section each.
          const sections = out.code === 0 ? out.text.split(/^(?=diff --git )/m).filter((section) => section.startsWith("diff --git ")) : [];
          if (sections.length === text.length) text.forEach((row, at) => patches.set(row.file, sections[at] ?? ""));
        }
        for (const row of run) {
          result.push({ ...row, patch: row.binary ? "" : (patches.get(row.file) ?? "") });
        }
      }
      return result;
    });
  }

  /**
   * A file in a snapshot: its bytes and git mode (`100644`, `100755`, `120000` for a symlink),
   * or null when it wasn't in it. `file` is worktree-relative.
   */
  show(hash: string, file: string): Promise<{ readonly data: Buffer; readonly mode: string } | null> {
    return this.#locked(async () => {
      const rel = this.#relative(file);
      if (rel === undefined) return null;
      const tree = await this.#run([...core, ...this.#args(["ls-tree", "-z", hash, "--", literal(rel)])]);
      if (tree.code !== 0) throw new SnapshotError("git couldn't read the checkpoint", tree.stderr);
      const entry = nulSplit(tree.text)[0];
      // "<mode> <type> <object>\t<path>"
      const match = entry === undefined ? null : /^(\d+) blob ([0-9a-f]+)\t/.exec(entry);
      if (!match?.[1] || !match[2]) return null;
      const blob = await this.#run(["--git-dir", this.gitdir, "cat-file", "blob", match[2]]);
      if (blob.code !== 0) throw new SnapshotError("git couldn't read a file from the checkpoint", blob.stderr);
      return { data: blob.stdout, mode: match[1] };
    });
  }

  /**
   * Which of these worktree-relative files a snapshot can't stand for: ignored ones, and ones
   * over the size limit that aren't in `hash`. Restoring such a file from the snapshot would
   * delete it, so review and rewind leave them alone.
   */
  excluded(hash: string, files: readonly string[]): Promise<Set<string>> {
    return this.#locked(async () => {
      const rels = [...new Set(files.flatMap((file) => this.#relative(file) ?? []))];
      if (rels.length === 0) return new Set<string>();
      await this.#sync();
      const out = await this.#ignore(rels);
      const rest = rels.filter((rel) => !out.has(rel));
      if (rest.length === 0) return out;
      const listed = await this.#run([...core, ...this.#args(["ls-tree", "-r", "-z", "--name-only", hash, "--", ...rest.map(literal)])]);
      if (listed.code !== 0) throw new SnapshotError("git couldn't read the checkpoint", listed.stderr);
      const inSnapshot = new Set(nulSplit(listed.text));
      for (const rel of await this.#large(rest.filter((rel) => !inSnapshot.has(rel)))) out.add(rel);
      return out;
    });
  }
}
