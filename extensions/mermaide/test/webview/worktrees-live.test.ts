import { execFileSync } from "node:child_process";
import { readFileSync, realpathSync, writeFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { WorktreeInventory, WorktreeTaskResult, WorktreeReview, WorktreeMergeResult } from "@mermaide/protocol";
import { claimWorkspace } from "../../../../core/packages/cli/src/runfile.ts";
import { startCore, type Cleanup } from "./support/live-core.ts";

const cleanups: Cleanup[] = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });

it("owns real worktree APIs without provider calls and retains an active worker until reviewed cleanup", async ({ onTestFailed }) => {
  let phase = "starting Core";
  onTestFailed(() => { console.error(`Live worktree fixture failed while ${phase}.`); });
  const core = await startCore(cleanups, { files: { "hello.txt": "base\n", ".gitignore": ".mermaide/\n" }, replies: [{ pieces: ["Must not be called"] }] });
  const workspace = realpathSync(core.workspace);
  const nullDevice = process.platform === "win32" ? "NUL" : "/dev/null";
  const git = (...args: string[]) => execFileSync("git", ["-C", workspace, ...args], { encoding: "utf8", env: { ...process.env, GIT_CONFIG_GLOBAL: nullDevice, GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0" } }).trim();
  phase = "initializing the Git fixture";
  git("init", "-b", "main", "--template=");
  git("add", "hello.txt", ".gitignore");
  git("-c", "user.name=Worktree fixture", "-c", "user.email=fixture@mermaide.local", "-c", `core.hooksPath=${nullDevice}`, "commit", "-m", "Fixture base");
  phase = "preparing the managed worktree";
  const inventory = await core.bridge.call("listWorktrees", {}); expect(inventory.ok).toBe(true);
  if (!inventory.ok) throw new Error(inventory.error.message);
  expect(WorktreeInventory.parse(inventory.value)).toMatchObject({ tasks: [], settings: { concurrency: 3, basePort: 3000 } });
  const prepared = await core.bridge.call("prepareWorktree", { body: { spec: "shop", task: "1.1" } });
  expect(prepared.ok).toBe(true); if (!prepared.ok) throw new Error(prepared.error.message);
  const { task } = WorktreeTaskResult.parse(prepared.value);
  expect(task.status).toBe("ready"); expect(task.root).not.toBe(workspace); expect(task.environment.PORT).toBe(String(task.portBase));
  expect(prepared.value).not.toHaveProperty("task.ownsDirectory");
  writeFileSync(join(task.root!, "hello.txt"), "reviewed work\n");
  expect((await core.bridge.call("completeWorktree", { params: { id: task.id }, body: {} })).ok).toBe(true);
  phase = "reviewing the task changes";
  const reviewed = await core.bridge.call("getWorktreeReview", { params: { id: task.id } });
  expect(reviewed.ok).toBe(true); if (!reviewed.ok) throw new Error(reviewed.error.message);
  const review = WorktreeReview.parse(reviewed.value); expect(review.patch).toContain("+reviewed work"); expect(review.canMerge).toBe(true);
  const claimed = await claimWorkspace({ workspace: task.root!, dataDir: join(dirname(workspace), "data") });
  expect(claimed.ok).toBe(true); if (!claimed.ok) throw new Error(claimed.error.message);
  try {
    phase = "merging while the worker owns the worktree";
    const merged = await core.bridge.call("mergeWorktree", { params: { id: task.id }, body: { reviewHash: review.reviewHash, mode: "merge", keep: false, reviewed: true } });
    expect(merged.ok).toBe(true); if (!merged.ok) throw new Error(merged.error.message);
    expect(WorktreeMergeResult.parse(merged.value)).toMatchObject({ retained: true, cleanupReason: expect.any(String) });
    expect(readFileSync(join(workspace, "hello.txt"), "utf8")).toBe("reviewed work\n");
    expect(existsSync(task.root!)).toBe(true);
  } finally { claimed.claim.lock.release(); }
  phase = "reviewing the task for removal";
  const current = await core.bridge.call("getWorktreeReview", { params: { id: task.id } }); expect(current.ok).toBe(true);
  if (!current.ok) throw new Error(current.error.message);
  phase = "removing the reviewed worktree";
  const removed = await core.bridge.call("removeWorktree", { params: { id: task.id }, body: { reviewHash: WorktreeReview.parse(current.value).reviewHash, reviewed: true } });
  expect(removed).toMatchObject({ ok: true, value: { removed: true, reason: null } });
  expect(existsSync(task.root!)).toBe(false); expect(git("status", "--porcelain")).toBe(""); expect(core.bodies).toHaveLength(0);
}, 30_000);
