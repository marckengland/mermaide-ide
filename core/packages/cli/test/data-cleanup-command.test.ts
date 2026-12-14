import { expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

it("drives category summary, exact cleanup review and permanent removal through the offline CLI", () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "mermaide-clean-command-"))), configDir = join(root, "config"), dataDir = join(configDir, "data"), home = join(root, "home"); mkdirSync(join(dataDir, "graph"), { recursive: true }); mkdirSync(home);
  const file = join(dataDir, "graph", "index.bin"); writeFileSync(file, "local cache".repeat(100000));
  const run = (args: string[]) => spawnSync(process.execPath, [fileURLToPath(new URL("../src/main.ts", import.meta.url)), "data", ...args, "--data-dir", dataDir, "--config-dir", configDir, "--json"], { encoding: "utf8", timeout: 15000, env: { PATH: process.env.PATH ?? "", HOME: home, USERPROFILE: home, MERMAIDE_TEST: "1", MERMAIDE_KEYCHAIN: "memory" } });
  try {
    const summary = run(["summary"]); expect(summary.status, summary.stderr).toBe(0); expect(JSON.parse(summary.stdout).summary.categories).toHaveLength(7);
    const prepared = run(["clean-plan", "code_graph", "--mode", "all"]); expect(prepared.status, prepared.stderr).toBe(0); const plan = JSON.parse(prepared.stdout);
    expect(plan.candidates).toHaveLength(1); expect(existsSync(file)).toBe(true);
    const unconfirmed = run(["clean-apply", plan.id, "--approve", plan.approvalHash]); expect(unconfirmed.status).toBe(2); expect(existsSync(file)).toBe(true);
    const stale = run(["clean-apply", plan.id, "--approve", "0".repeat(64), "--confirm"]); expect(stale.status).toBe(1); expect(existsSync(file)).toBe(true);
    const removed = run(["clean-apply", plan.id, "--approve", plan.approvalHash, "--confirm", "--recovery", "discard"]); expect(removed.status, removed.stderr).toBe(0); expect(existsSync(file)).toBe(false); expect(JSON.parse(removed.stdout).reclaimedBytes).toBeGreaterThan(0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
