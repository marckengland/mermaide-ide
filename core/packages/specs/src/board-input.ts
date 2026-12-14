import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readSync, realpathSync, lstatSync } from "node:fs";
import path from "node:path";
import { withoutTaskStatuses } from "./impact.ts";

export function boardInputHash(files: readonly { name: string; text: string }[]): string {
  return createHash("sha256").update(JSON.stringify(files.filter(file => ["requirements.md", "design.md", "tasks.md"].includes(file.name)).map(file => [file.name, file.name === "tasks.md" ? withoutTaskStatuses(file.text) : file.text]).sort(([a], [b]) => a!.localeCompare(b!)))).digest("hex");
}

/** Fresh bounded regular-file reads, including after hooks and model selection yield. */
export function readBoardInputHash(input: { directory: string; quick: boolean; readAllowed: (file: string) => boolean; allowMissing?: boolean }): string {
  const files: { name: string; text: string }[] = [];
  for (const name of input.quick ? ["tasks.md"] : ["requirements.md", "design.md", "tasks.md"]) {
    const file = path.join(input.directory, name);
    if (input.allowMissing) { try { lstatSync(file); } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") continue; throw error; } }
    if (!input.readAllowed(file) || realpathSync.native(file) !== file) throw new Error("Queued spec inputs are unreadable or linked.");
    const descriptor = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const before = fstatSync(descriptor); if (!before.isFile() || before.size > 2 * 1024 * 1024) throw new Error("Queued spec inputs exceed their inspection limit.");
      const bytes = Buffer.alloc(before.size + 1); let length = 0;
      while (length < bytes.length) { const count = readSync(descriptor, bytes, length, bytes.length - length, null); if (!count) break; length += count; }
      const after = fstatSync(descriptor), text = bytes.subarray(0, length).toString("utf8");
      if (length !== before.size || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs || realpathSync.native(file) !== file || !input.readAllowed(file) || !Buffer.from(text).equals(bytes.subarray(0, length))) throw new Error("Queued spec inputs changed during inspection.");
      files.push({ name, text });
    } finally { closeSync(descriptor); }
  }
  return boardInputHash(files);
}
