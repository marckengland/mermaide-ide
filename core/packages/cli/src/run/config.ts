import { randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { z } from "zod";
import { PermissionsFile, readPermissionsFile } from "@mermaide/policy";

export const RunConfig = z.object({ id: z.string().regex(/^ci-run-[a-f0-9-]{36}$/), policy: PermissionsFile, budgetUsd: z.number().finite().min(0).max(1_000_000) }).strict();
export type RunConfig = z.infer<typeof RunConfig>;
export function snapshotRunConfig(file: string, budgetUsd: number): RunConfig {
  try {
    const result = readPermissionsFile(file);
    if (!result.ok || !result.exists) throw new Error();
    return RunConfig.parse({ id: "ci-run-" + randomUUID(), policy: PermissionsFile.parse(result.config), budgetUsd });
  } catch { throw new Error("The run policy must be an existing, valid version 1 permissions file."); }
}
export function readRunConfig(file: string): RunConfig {
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = fstatSync(fd);
    if (!before.isFile() || before.size > 262144 || before.uid !== process.getuid?.() || (before.mode & 0o077) !== 0) throw new Error("Run configuration requires a bounded private regular file.");
    const bytes = Buffer.alloc(before.size + 1); let total = 0;
    while (total < bytes.length) { const count = readSync(fd, bytes, total, bytes.length - total, total); if (!count) break; total += count; }
    const after = fstatSync(fd);
    if (total !== before.size || after.size !== before.size || after.mtimeMs !== before.mtimeMs || after.ctimeMs !== before.ctimeMs) throw new Error("Run configuration changed during reading.");
    return RunConfig.parse(JSON.parse(bytes.subarray(0, total).toString("utf8")));
  } finally { closeSync(fd); }
}
