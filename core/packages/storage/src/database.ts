import { closeSync, mkdirSync, openSync } from "node:fs";
import { dirname } from "node:path";
import Database from "better-sqlite3";
import { ensureWindowsPrivateDirectory, verifyExistingWindowsPrivateFile, verifyWindowsPrivatePath } from "./windows-privacy.ts";

export type Db = Database.Database;

/** Verify existing database and auxiliary files before SQLite follows their names.
 * New Windows databases start as empty, ACL-checked regular files. */
function prepareWindowsDatabase(path: string): void {
  ensureWindowsPrivateDirectory(dirname(path));
  if (!verifyExistingWindowsPrivateFile(path)) {
    try { closeSync(openSync(path, "wx", 0o600)); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
    verifyWindowsPrivatePath(path, false);
  }
  for (const suffix of ["-wal", "-shm", "-journal"]) verifyExistingWindowsPrivateFile(path + suffix);
}


/**
 * Open (or create) a SQLite database for the Core.
 * WAL mode lets readers run while a write is in progress, and `synchronous = FULL`
 * fsyncs the WAL on every commit, so a committed write survives a process crash and a
 * power loss. Pass ":memory:" in tests.
 */
export function openDatabase(path: string): Db {
  // Sessions hold prompts, code, and tool output: folders the Core creates are private to the user.
  if (path !== ":memory:") {
    if (process.platform === "win32") prepareWindowsDatabase(path);
    else mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  }
  const db = new Database(path, { timeout: BUSY_TIMEOUT_MS });
  try {
    enableWal(db);
    // FULL, not NORMAL: the write-ahead "running" mark on a side-effect tool call must survive
    // power loss too, or the call would look "never started" and run again after reboot.
    db.pragma("synchronous = FULL");
    db.pragma("foreign_keys = ON");
  } catch (error) {
    // A file that isn't a database fails here: close it, or its handle stays open (and on
    // Windows the file stays locked) for as long as the process runs.
    db.close();
    throw error;
  }
  return db;
}

const BUSY_TIMEOUT_MS = 5000;
const sleeper = new Int32Array(new SharedArrayBuffer(4));

/**
 * Switch to WAL mode. On a new file this needs an exclusive lock, and when another process is
 * opening the same file at the same moment SQLite reports SQLITE_BUSY at once instead of
 * waiting (its busy handler isn't used for this). Retry until the busy timeout; once the file is
 * in WAL mode it stays there, so this only matters for the first opens of a shared database.
 */
function enableWal(db: Database.Database): void {
  const deadline = Date.now() + BUSY_TIMEOUT_MS;
  for (;;) {
    try {
      db.pragma("journal_mode = WAL");
      return;
    } catch (error) {
      if (!(error instanceof Database.SqliteError && error.code.startsWith("SQLITE_BUSY")) || Date.now() > deadline) throw error;
      Atomics.wait(sleeper, 0, 0, 5 + Math.floor(Math.random() * 10));
    }
  }
}

/**
 * Take an exclusive, process-lifetime lock on `path` (created if needed), or return undefined
 * if another connection holds it. The OS drops the lock when the holder exits, crashes, or is
 * killed, so there's no stale state and no pid guessing. It's SQLite's own file locking
 * (fcntl on POSIX, LockFileEx on Windows) on a separate lock database.
 *
 * The lock is SQLite's RESERVED lock (`BEGIN IMMEDIATE`, never committed), not its EXCLUSIVE
 * lock. SQLite takes either one after a SHARED lock, and a shared lock only blocks EXCLUSIVE:
 * with `BEGIN EXCLUSIVE`, processes asking at the same instant each held a shared lock the others
 * had to wait out, and with no busy timeout every one of them could be refused (task 1.6: six
 * Cores started at once, and none ran). Shared locks don't block RESERVED, and only one
 * connection holds RESERVED at a time, so of processes asking at once exactly one gets it. Nothing
 * ever writes the lock database, so no connection asks for anything stronger.
 */
export function acquireExclusiveLock(path: string, timeoutMs = 0): { readonly release: () => void } | undefined {
  if (process.platform === "win32") prepareWindowsDatabase(path);
  else mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const lock = new Database(path, { timeout: timeoutMs });
  try {
    lock.exec("BEGIN IMMEDIATE");
  } catch (error) {
    lock.close();
    if (error instanceof Database.SqliteError && error.code.startsWith("SQLITE_BUSY")) return undefined;
    throw error;
  }
  // Keep a strong reference: if the connection were garbage-collected, its finalizer would
  // close it and silently drop the lock while the caller still thinks it holds it.
  heldLocks.add(lock);
  let released = false;
  return {
    release: () => {
      if (released) return;
      released = true;
      heldLocks.delete(lock);
      lock.close();
    },
  };
}

const heldLocks = new Set<Database.Database>();
