import { closeSync, chmodSync, lstatSync, mkdirSync, openSync, opendirSync } from "node:fs";
import { join } from "node:path";
import { acquireExclusiveLock } from "../database.ts";
import type { DataRoots } from "./types.ts";
import { hasPendingDataRestore } from "./restore-journal.ts";
import { ensureWindowsPrivateDirectory, verifyWindowsPrivatePath } from "../windows-privacy.ts";

type Lock = { readonly release: () => void };
export class DataMaintenanceBusyError extends Error {
  constructor(message: string) { super(message); this.name = "DataMaintenanceBusyError"; }
}

function privateDirectory(path: string): void {
  if (process.platform === "win32") { ensureWindowsPrivateDirectory(path); return; }
  mkdirSync(path, { recursive: true, mode: 0o700 });
  const stat = lstatSync(path);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error("Maintenance requires an owned directory, not a link");
  if (process.getuid && stat.uid !== process.getuid()) throw new Error("Maintenance directory belongs to another user");
  if ((stat.mode & 0o077) !== 0) chmodSync(path, 0o700);
}

export function managedWorkspaceDirectory(dataDir: string, hash: string): string {
  if (!/^[0-9a-f]{32}$/.test(hash)) throw new Error("Invalid workspace storage identity");
  privateDirectory(dataDir);
  privateDirectory(join(dataDir, "workspaces"));
  const path = join(dataDir, "workspaces", hash); privateDirectory(path); return path;
}

function ordinaryLock(path: string): void {
  try { const fd = openSync(path, "wx", 0o600); closeSync(fd); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
  if (process.platform === "win32") verifyWindowsPrivatePath(path, false);
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.isSymbolicLink()) throw new Error("Maintenance lock must be an ordinary file, not a link");
  if (process.getuid && stat.uid !== process.getuid()) throw new Error("Maintenance lock belongs to another user");
}

/** The data root and this lock must stay in place during restore; replace reviewed contents only. */
export function acquireDataMaintenanceGate(dataDir: string, waitMs = 0): Lock | undefined {
  privateDirectory(dataDir); privateDirectory(join(dataDir, "lifecycle"));
  const path = join(dataDir, "lifecycle", "maintenance.lock.db"); ordinaryLock(path);
  return acquireExclusiveLock(path, waitMs);
}

/** Startup and maintenance share this gate, including namespace creation. */
export function tryAcquireWorkspaceOwnership(dataDir: string, hash: string): { readonly kind: "acquired"; readonly lock: Lock } | { readonly kind: "maintenance" | "busy" | "recovery" } {
  const gate = acquireDataMaintenanceGate(dataDir, 250);
  if (!gate) return { kind: "maintenance" };
  try {
    if (hasPendingDataRestore(dataDir)) return { kind: "recovery" };
    const path = join(managedWorkspaceDirectory(dataDir, hash), "core.lock"); ordinaryLock(path);
    const lock = acquireExclusiveLock(path);
    return lock ? { kind: "acquired", lock } : { kind: "busy" };
  } finally { gate.release(); }
}

/** Holds the startup gate before proving that every persisted workspace is offline. */
export async function withDataMaintenance<T>(roots: DataRoots, operation: () => Promise<T>): Promise<T> {
  const gate = acquireDataMaintenanceGate(roots.dataDir);
  if (!gate) throw new DataMaintenanceBusyError("User data maintenance is already running; retry when it finishes");
  const held: Lock[] = [];
  try {
    const path = join(roots.dataDir, "workspaces");
    let exists = true;
    try { const stat = lstatSync(path); if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error("Workspace storage must be a directory, not a link"); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") exists = false; else throw error; }
    if (exists) {
      const directory = opendirSync(path);
      try {
        let count = 0;
        for (let entry = directory.readSync(); entry; entry = directory.readSync()) {
          if (++count > 10_000) throw new Error("Too many workspace namespaces for safe maintenance");
          const candidate = join(path, entry.name), stat = lstatSync(candidate);
          if (stat.isSymbolicLink()) throw new Error("Workspace namespace must be a directory, not a link");
          if (!/^[0-9a-f]{32}$/.test(entry.name)) continue;
          if (!stat.isDirectory()) throw new Error("Invalid workspace storage directory");
          const lockPath = join(managedWorkspaceDirectory(roots.dataDir, entry.name), "core.lock"); ordinaryLock(lockPath);
          const lock = acquireExclusiveLock(lockPath);
          if (!lock) throw new DataMaintenanceBusyError("A Core is using this user data; stop it before maintenance");
          held.push(lock);
        }
      } finally { directory.closeSync(); }
    }
    privateDirectory(roots.configDir);
    return await operation();
  } finally { held.reverse().forEach(lock => lock.release()); gate.release(); }
}
