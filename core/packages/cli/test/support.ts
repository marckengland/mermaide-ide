// Cleanup for the tests that start Core processes. Windows keeps a process's open files (the
// SQLite databases, logs, the workspace lock) locked until the process is gone, so a temp folder
// is removed only after its Core has exited, with retries as a backstop for handles the OS
// releases a moment later.
import type { ChildProcess } from "node:child_process";
import { rmSync } from "node:fs";

/** Kill `child` with SIGKILL unless it has already exited, and resolve once it has. */
export function stopChild(child: ChildProcess): Promise<void> {
  if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
  child.kill("SIGKILL");
  return exited;
}

/** Remove a temp folder, retrying while the OS still holds a handle in it (EBUSY, EPERM on Windows). */
export function removeDir(dir: string): void {
  rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}
