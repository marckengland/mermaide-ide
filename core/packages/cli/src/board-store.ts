import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, realpath, rename, unlink } from "node:fs/promises";
import path from "node:path";
import { verifyWindowsPrivatePath } from "../../storage/src/windows-privacy.ts";

/** Private metadata only. The owning workspace Core serializes writers. */
export async function boardText(file: string, privateOnly = true): Promise<string | null> {
  const parent = await lstat(path.dirname(file));
  if (process.platform === "win32") verifyWindowsPrivatePath(path.dirname(file), true, privateOnly);
  if (!parent.isDirectory() || parent.isSymbolicLink() || await realpath(path.dirname(file)) !== path.dirname(file) || process.platform !== "win32" && ((parent.mode & (privateOnly ? 0o077 : 0o022)) || process.getuid && parent.uid !== process.getuid())) throw new Error("Task board storage must be owned by this user and protected from other writers.");
  let handle;
  try { handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return null; throw error; }
  try {
    const before = await handle.stat();
    if (process.platform === "win32") {
      verifyWindowsPrivatePath(file, false, privateOnly);
      const named = await lstat(file);
      if (named.ino !== before.ino || named.dev !== before.dev) throw new Error("Task board metadata changed before reading.");
    }
    if (!before.isFile() || before.size > 4 * 1024 * 1024 || process.platform !== "win32" && (before.mode & (privateOnly ? 0o077 : 0o022) || process.getuid && before.uid !== process.getuid())) throw new Error("Task board metadata is unsafe or exceeds its limit.");
    const bytes = Buffer.alloc(before.size + 1); let length = 0;
    while (length < bytes.length) { const result = await handle.read(bytes, length, bytes.length - length, null); if (!result.bytesRead) break; length += result.bytesRead; }
    const after = await handle.stat(), text = bytes.subarray(0, length).toString("utf8");
    if (length !== before.size || after.mtimeMs !== before.mtimeMs || after.ctimeMs !== before.ctimeMs || !Buffer.from(text).equals(bytes.subarray(0, length))) throw new Error("Task board metadata changed while reading.");
    return text;
  } finally { await handle.close(); }
}

export async function saveBoard(file: string, state: unknown): Promise<void> {
  await boardText(file);
  const temporary = file + "." + randomUUID() + ".tmp";
  const handle = await open(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try {
    if (process.platform === "win32") verifyWindowsPrivatePath(temporary, false);
    await handle.writeFile(JSON.stringify(state) + "\n"); await handle.sync();
  }
  finally { await handle.close(); }
  try { await rename(temporary, file); }
  finally { await unlink(temporary).catch(() => {}); }
}
