// The run file and the workspace lock. main.ts claims the workspace with this module before it
// loads the rest of the Core, so keep its imports light: no server, engine, or tools here.
import { createHash } from "node:crypto";
import { chmodSync, closeSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, unlinkSync, writeSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { RunFile } from "@mermaide/protocol";
import { tryAcquireWorkspaceOwnership } from "@mermaide/storage";
import { ensureWindowsPrivateDirectory, verifyWindowsPrivatePath } from "../../storage/src/windows-privacy.ts";

import { defaultDataDir, workspaceHash, runFilePath } from "./discovery.ts";
export { defaultDataDir, workspaceHash, runFilePath } from "./discovery.ts";
export const defaultConfigDir = (): string => join(homedir(), ".mermaide");

/** The workspace's own session database. Only the Core holding the workspace lock opens it. */
export const workspaceDbPath = (dataDir: string, hash: string): string => join(dataDir, "workspaces", hash, "core.db");

export const workspaceLockPath = (dataDir: string, hash: string): string => join(dataDir, "workspaces", hash, "core.lock");

const errorCode = (error: unknown): string | undefined =>
  typeof error === "object" && error !== null && "code" in error && typeof error.code === "string" ? error.code : undefined;

/**
 * Create `path` (and parents) as a directory only this user can use. An existing directory
 * must be a real directory (not a symlink) owned by this user; group and other permissions
 * are removed. On Windows the native verifier checks the actual inherited owner and DACL.
 */
export function ensurePrivateDir(path: string): void {
  if (process.platform === "win32") { ensureWindowsPrivateDirectory(path); return; }
  mkdirSync(path, { recursive: true, mode: 0o700 });
  const stat = lstatSync(path);
  if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error(`${path} must be a directory, not a link`);
  const uid = process.getuid?.();
  if (uid !== undefined && stat.uid !== uid) throw new Error(`${path} belongs to another user`);
  if ((stat.mode & 0o077) !== 0) chmodSync(path, 0o700);
}

export function readRunFile(path: string): RunFile | undefined {
  try {
    if (process.platform === "win32") verifyWindowsPrivatePath(path, false);
    const parsed = RunFile.safeParse(JSON.parse(readFileSync(path, "utf8")));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Write the run file atomically with mode 0600: a new private temp file, fsynced, then renamed
 * over the old one. Call only while holding the workspace lock, so no other Core writes it.
 */
export function writeRunFile(path: string, content: RunFile): void {
  ensurePrivateDir(dirname(path));
  const temp = `${path}.${content.pid}.tmp`;
  try {
    if (process.platform === "win32") verifyWindowsPrivatePath(temp, false);
    unlinkSync(temp); // a leftover from a crashed process that had the same pid
  } catch (error) {
    if (errorCode(error) !== "ENOENT") throw error;
  }
  if (process.platform === "win32") {
    try { verifyWindowsPrivatePath(path, false); }
    catch (error) { if (errorCode(error) !== "ENOENT") throw error; }
  }
  // "wx" creates a new file, so the 0600 mode always applies.
  const fd = openSync(temp, "wx", 0o600);
  try {
    if (process.platform === "win32") verifyWindowsPrivatePath(temp, false);
    writeSync(fd, `${JSON.stringify(content, null, 2)}\n`);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(temp, path);
  if (process.platform === "win32") verifyWindowsPrivatePath(path, false);
}

/** Remove the run file if it's still this process's. */
export function removeRunFile(path: string, pid: number): void {
  if (readRunFile(path)?.pid !== pid) return;
  try {
    unlinkSync(path);
  } catch {
    // Already gone.
  }
}

/**
 * Take the workspace's single-instance lock: an OS file lock held for the life of the process
 * (see `acquireExclusiveLock`). Two Cores on one workspace would share its database, and each
 * would treat the other's running turns as crashed. The OS drops the lock when the process
 * dies, so a crash never leaves a stale lock behind.
 */
export function acquireWorkspaceLock(dataDir: string, hash: string): { readonly release: () => void } | undefined {
  const result = tryAcquireWorkspaceOwnership(dataDir, hash);
  return result.kind === "acquired" ? result.lock : undefined;
}

/** A workspace this process holds the single-instance lock for. */
export interface WorkspaceClaim {
  /** The workspace's canonical path. */
  readonly workspace: string;
  readonly hash: string;
  readonly runFile: string;
  readonly lock: { readonly release: () => void };
}

export type ClaimError =
  | { readonly kind: "bad_workspace"; readonly message: string }
  | { readonly kind: "recovery_required"; readonly message: string }
  | { readonly kind: "already_running"; readonly message: string; readonly existing: RunFile | undefined };

/**
 * Resolve the workspace and take its lock. main.ts does this before it loads the rest of the
 * Core: a second Core for the workspace then refuses (exit 3) in the time it takes to load this
 * module, not the whole Core, and never runs any of the Core's module code.
 */
export function claimWorkspace(input: { readonly workspace: string; readonly dataDir: string }): { readonly ok: true; readonly claim: WorkspaceClaim } | { readonly ok: false; readonly error: ClaimError } {
  let workspace: string;
  try {
    workspace = realpathSync.native(resolve(input.workspace));
  } catch {
    return { ok: false, error: { kind: "bad_workspace", message: `The workspace folder ${input.workspace} doesn't exist` } };
  }
  const hash = workspaceHash(workspace);
  const runFile = runFilePath(input.dataDir, hash);
  ensurePrivateDir(input.dataDir);
  const ownership = tryAcquireWorkspaceOwnership(input.dataDir, hash);
  if (ownership.kind === "recovery") return { ok: false, error: { kind: "recovery_required", message: "An interrupted data restore requires recovery before Core startup." } };
  if (ownership.kind === "maintenance") return { ok: false, error: { kind: "already_running", message: "User data maintenance is running; retry when it finishes.", existing: undefined } };
  const lock = ownership.kind === "acquired" ? ownership.lock : undefined;
  if (!lock) {
    const existing = readRunFile(runFile);
    const where = existing ? ` (pid ${existing.pid}, port ${existing.port})` : "";
    return { ok: false, error: { kind: "already_running", message: `A Core${where} is already running for ${workspace}.`, existing } };
  }
  return { ok: true, claim: { workspace, hash, runFile, lock } };
}
