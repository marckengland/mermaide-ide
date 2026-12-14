import { afterEach, expect, it } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, existsSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import { withDataMaintenance } from "../src/lifecycle/maintenance.ts";
import { claimWorkspace } from "../../cli/src/runfile.ts";

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "mermaide-maintenance-"))); cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const dataDir = join(root, "data"), workspace = join(root, "workspace"); mkdirSync(workspace); mkdirSync(dataDir);
  return { root, dataDir, workspace, configDir: root };
}
async function worker(mode: "claim" | "maintenance", dataDir: string, workspace: string) {
  const child = spawn(process.execPath, [fileURLToPath(new URL("./support/maintenance-worker.mjs", import.meta.url)), mode, dataDir, workspace], { stdio: ["ignore", "pipe", "pipe"] });
  let output = "", error = "";
  const ended = new Promise<void>(resolve => child.once("exit", () => resolve()));
  cleanups.push(async () => { child.kill("SIGTERM"); await ended; });
  const ready = new Promise<string>((resolve, reject) => {
    child.stderr.on("data", data => { error += String(data); });
    child.stdout.on("data", data => { output += String(data); if (output.includes("\n")) resolve(output.trim()); });
    child.once("error", reject); child.once("exit", () => { if (!output.includes("\n")) reject(new Error(error || "Worker exited before readiness")); });
  });
  return { child, ready, ended };
}

it("refuses maintenance while a different process owns a workspace and releases the gate", async () => {
  const roots = fixture(), owner = await worker("claim", roots.dataDir, roots.workspace);
  expect(await owner.ready).toBe("owned");
  let ran = false;
  await expect(withDataMaintenance(roots, async () => { ran = true; })).rejects.toThrow(/Core|in use|busy/i);
  expect(ran).toBe(false);
  owner.child.kill("SIGTERM"); await owner.ended;
  expect(await withDataMaintenance(roots, async () => "safe")).toBe("safe");
}, 15000);

it("blocks a new Core claim and a second maintainer until the first operation releases ownership", async () => {
  const roots = fixture(), holder = await worker("maintenance", roots.dataDir, roots.workspace);
  expect(await holder.ready).toBe("held");
  const claimant = await worker("claim", roots.dataDir, roots.workspace);
  expect(await claimant.ready).toBe("blocked");
  await expect(withDataMaintenance(roots, async () => 1)).rejects.toThrow(/maintenance|busy/i);
  holder.child.kill("SIGTERM"); await holder.ended;
  const claimed = claimWorkspace({ workspace: roots.workspace, dataDir: roots.dataDir });
  expect(claimed.ok).toBe(true); if (claimed.ok) claimed.claim.lock.release();
}, 15000);

it("releases every workspace lock after an operation fails", async () => {
  const roots = fixture(), original = claimWorkspace({ workspace: roots.workspace, dataDir: roots.dataDir });
  expect(original.ok).toBe(true); if (!original.ok) throw new Error(original.error.message); original.claim.lock.release();
  await expect(withDataMaintenance(roots, async () => { throw new Error("Injected restore failure"); })).rejects.toThrow("Injected restore failure");
  const after = claimWorkspace({ workspace: roots.workspace, dataDir: roots.dataDir });
  expect(after.ok).toBe(true); if (after.ok) after.claim.lock.release();
});

it("refuses linked workspace namespaces before creating a lock outside the data root", async () => {
  const roots = fixture(), outside = fixture();
  mkdirSync(join(roots.dataDir, "workspaces"));
  symlinkSync(outside.root, join(roots.dataDir, "workspaces", "a".repeat(32)), "dir");
  await expect(withDataMaintenance(roots, async () => "unsafe")).rejects.toThrow(/link|directory/i);
  expect(existsSync(join(outside.root, "core.lock"))).toBe(false);
});
