import { constants } from "node:fs";
import { lstat, open } from "node:fs/promises";
import { WorktreeError } from "./types.ts";

export async function readBytes(file: string, limit = 16 * 1024 * 1024): Promise<Buffer> {
  const before = await lstat(file);
  if (!before.isFile() || before.isSymbolicLink() || before.size > limit) throw new WorktreeError("unsafe", "An owned file is linked, unsupported, or exceeds the inspection limit.");
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const first = await handle.stat(), bytes = Buffer.alloc(before.size + 1); let length = 0;
    while (length < bytes.length) { const result = await handle.read(bytes, length, bytes.length - length, null); if (!result.bytesRead) break; length += result.bytesRead; }
    const last = await handle.stat();
    if (length !== before.size || first.ino !== before.ino || first.dev !== before.dev || last.mtimeMs !== first.mtimeMs || last.ctimeMs !== first.ctimeMs) throw new WorktreeError("conflict", "An owned file changed during inspection.");
    return bytes.subarray(0, length);
  } finally { await handle.close(); }
}
export async function smallFile(file: string, limit = 2 * 1024 * 1024): Promise<string> {
  const bytes = await readBytes(file, limit), result = bytes.toString("utf8");
  if (!Buffer.from(result).equals(bytes)) throw new WorktreeError("unsafe", "Owned metadata must be valid UTF-8.");
  return result;
}
