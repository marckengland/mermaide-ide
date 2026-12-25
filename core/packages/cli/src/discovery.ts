import { constants, closeSync, fstatSync, lstatSync, openSync, readSync, realpathSync } from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { RunFile } from "@mermaide/protocol";
import { verifyWindowsPrivatePath } from "../../storage/src/windows-privacy.ts";
export const defaultDataDir = (): string => path.join(homedir(), ".mermaide", "data");
export const workspaceHash = (workspace: string): string => createHash("sha256").update(realpathSync.native(workspace)).digest("hex").slice(0,32);
export const runFilePath = (dataDir: string, hash: string): string => path.join(dataDir, "run", hash + ".json");
function privateEntry(file: string, directory: boolean): void {
  if (process.platform === "win32") { verifyWindowsPrivatePath(file, directory); return; }
  const info = lstatSync(file);
  if (info.isSymbolicLink() || (directory ? !info.isDirectory() : !info.isFile()) || info.uid !== process.getuid?.() || (info.mode & 0o077) !== 0) throw new Error("Core discovery requires private, user-owned files and directories without symlinks.");
}
export function readAttachRunFile(input: { workspace: string; dataDir: string }): RunFile | undefined {
  const workspace = realpathSync.native(path.resolve(input.workspace)), hash = workspaceHash(workspace);
  try {
    privateEntry(input.dataDir, true);
    const dataDir = realpathSync.native(path.resolve(input.dataDir)), file = runFilePath(dataDir, hash);
    privateEntry(dataDir, true); privateEntry(path.dirname(file), true); privateEntry(file, false);
    if (realpathSync(path.dirname(file)) !== path.resolve(path.dirname(file))) throw new Error("Core discovery refuses a symlinked run directory.");
    const before = lstatSync(file), fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const opened = fstatSync(fd);
      if (opened.ino !== before.ino || opened.dev !== before.dev || opened.size > 16_384 || !opened.isFile()) throw new Error("Core discovery file changed or exceeds its limit.");
      const bytes = Buffer.alloc(opened.size + 1); let total = 0;
      while (total < bytes.length) { const count = readSync(fd, bytes, total, bytes.length - total, total); if (!count) break; total += count; }
      const after = fstatSync(fd);
      if (total !== opened.size || after.size !== opened.size || after.mtimeMs !== opened.mtimeMs || after.ctimeMs !== opened.ctimeMs) throw new Error("Core discovery file changed while reading.");
      if (process.platform === "win32") {
        privateEntry(file, false);
        const current = lstatSync(file);
        if (current.ino !== opened.ino || current.dev !== opened.dev) throw new Error("Core discovery file changed while reading.");
      }
      const run = RunFile.parse(JSON.parse(bytes.subarray(0, total).toString("utf8")));
      if (run.workspace !== workspace || run.workspaceHash !== hash) throw new Error("The Core run file belongs to a different workspace.");
      return run;
    } finally { closeSync(fd); }
  } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw error; }
}
