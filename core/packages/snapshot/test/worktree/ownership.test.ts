import { existsSync } from "node:fs";
import { mkdir, open, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { WorktreeManager } from "../../src/worktree/manager.ts";
import { fixture, git } from "./fixture.ts";

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => { for (const dispose of cleanup.splice(0).reverse()) await dispose(); });
async function setup() { const h = await fixture(); cleanup.push(() => h.dispose()); return h; }

it("recognizes worker workspaces only with a matching registry record and Git metadata", async () => {
  const h = await setup();
  const task = await h.manager.prepare({ spec: "ownership", task: "worker" });
  const worker = { workspace: task.root!, dataDir: h.dataDir };
  expect(await WorktreeManager.isOwnedWorkspace(worker)).toBe(true);
  expect(await WorktreeManager.isOwnedWorkspace(h.input)).toBe(false);

  const unregistered = path.join(path.dirname(worker.workspace), "unregistered");
  await mkdir(unregistered, { mode: 0o700 });
  expect(await WorktreeManager.isOwnedWorkspace({ ...worker, workspace: unregistered })).toBe(false);

  // Git for Windows marks this pointer hidden. Open the existing file without truncation.
  const pointer = Buffer.from(`gitdir: ${path.join(h.workspace, ".git")}\n`);
  const marker = await open(path.join(worker.workspace, ".git"), "r+");
  try {
    await marker.writeFile(pointer);
    await marker.truncate(pointer.length);
  } finally {
    await marker.close();
  }
  expect(await WorktreeManager.isOwnedWorkspace(worker)).toBe(false);
});

it("retains source state when the host cannot acquire exclusive idle ownership", async () => {
  const h = await setup(), task = await h.manager.prepare({ spec: "ownership", task: "busy" });
  await writeFile(path.join(task.root!, "hello.txt"), "owned worker\n"); await h.manager.complete(task.id);
  const before = await git(task.root!, "rev-parse", "HEAD"); await h.manager.close(); let acquired = 0;
  const manager = await WorktreeManager.open({ ...h.input, acquireIdle: async root => { expect(root).toBe(task.root); acquired++; return undefined; } });
  cleanup.push(() => manager.close());
  const review = await manager.review(task.id), result = await manager.merge(task.id, { reviewHash: review.reviewHash, mode: "merge", keep: false });
  expect(acquired).toBe(1); expect(result.retained).toBe(true); expect(result.cleanupReason).toMatch(/Core|worker|ownership/i);
  expect(await git(task.root!, "rev-parse", "HEAD")).toBe(before);
  expect(await readFile(path.join(task.root!, "hello.txt"), "utf8")).toBe("owned worker\n");
});

it("holds host ownership through source alignment and removal, then releases it", async () => {
  const h = await setup(), task = await h.manager.prepare({ spec: "ownership", task: "idle" });
  await writeFile(path.join(task.root!, "hello.txt"), "idle worker\n"); await h.manager.complete(task.id); await h.manager.close();
  let acquired = false, released = false, removedAtRelease = false;
  const manager = await WorktreeManager.open({ ...h.input, acquireIdle: async root => {
    expect(root).toBe(task.root); acquired = true;
    return () => { removedAtRelease = !existsSync(task.root!); released = true; };
  } });
  cleanup.push(() => manager.close());
  const review = await manager.review(task.id), result = await manager.merge(task.id, { reviewHash: review.reviewHash, mode: "squash", keep: false });
  expect(acquired).toBe(true); expect(released).toBe(true); expect(removedAtRelease).toBe(true); expect(result.retained).toBe(false);
  expect(await readFile(path.join(h.workspace, "hello.txt"), "utf8")).toBe("idle worker\n");
});
