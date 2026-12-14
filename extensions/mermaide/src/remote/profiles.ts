import { constants, closeSync, fstatSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { ensurePrivateDir } from "../../../../core/packages/cli/src/runfile.ts";
import type { RemoteTarget } from "../../../../core/packages/cli/src/remote/target.ts";

/** Machine-local reviewed targets. No tokens, credentials, or workspace settings. */
export class MachineProfiles {
  constructor(readonly directory: string) { ensurePrivateDir(directory); }
  get(id: string): unknown {
    if (!/^[a-f0-9]{32}$/.test(id)) return undefined;
    let fd: number | undefined;
    try {
      fd = openSync(join(this.directory, id + ".json"), constants.O_RDONLY | constants.O_NOFOLLOW);
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0 || stat.size > 20000) return undefined;
      return JSON.parse(readFileSync(fd, "utf8"));
    } catch { return undefined; } finally { if (fd !== undefined) closeSync(fd); }
  }
  async put(id: string, target: Omit<RemoteTarget, "commit" | "buildId">): Promise<void> {
    if (!/^[a-f0-9]{32}$/.test(id)) throw Error("Invalid remote profile ID.");
    ensurePrivateDir(this.directory);
    const temporary = join(this.directory, id + "." + randomBytes(8).toString("hex") + ".tmp");
    try {
      writeFileSync(temporary, JSON.stringify(target) + "\n", { mode: 0o600, flag: "wx" });
      renameSync(temporary, join(this.directory, id + ".json"));
    } finally { rmSync(temporary, { force: true }); }
  }
}
