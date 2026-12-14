import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { ToolContext } from "@mermaide/engine";
import { SessionId, TurnId } from "@mermaide/protocol";

const dirs: string[] = [];

/**
 * A temp folder, canonical like the product's paths (`realpathSync.native`: macOS's /var is
 * /private/var, and Windows' 8.3 short names are expanded). Removed by `cleanup`. On Linux
 * it's under the home folder: the sandbox gives each command a private /tmp.
 */
export function tempDir(prefix = "mermaide-tools-"): string {
  const dir = realpathSync.native(mkdtempSync(join(process.platform === "linux" ? homedir() : tmpdir(), prefix)));
  dirs.push(dir);
  return dir;
}

export function cleanup(): void {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
}

/** Write files under `root`, making folders. */
export function files(root: string, entries: Record<string, string>): void {
  for (const [file, content] of Object.entries(entries)) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), content);
  }
}

export const context = (signal: AbortSignal = new AbortController().signal): ToolContext => ({
  sessionId: SessionId.parse("ses_00000000000000000000000001"),
  turnId: TurnId.parse("trn_00000000000000000000000001"),
  callId: "tc_1",
  idempotencyKey: "key",
  signal,
});
