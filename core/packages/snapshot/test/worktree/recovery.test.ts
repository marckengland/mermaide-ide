import { existsSync } from "node:fs";
import { readFile, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { WorktreeManager } from "../../src/worktree/manager.ts";
import { fixture, git } from "./fixture.ts";

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => { for (const dispose of cleanup.splice(0).reverse()) await dispose(); });
async function setup() { const h = await fixture(); cleanup.push(() => h.dispose()); return h; }

it("preserves another Git lock and permits an explicit fresh review after the lock is released", async () => {
  const h = await setup(), task = await h.manager.prepare({ spec: "recovery", task: "lock" });
  await writeFile(path.join(task.root!, "hello.txt"), "recoverable task\n"); await h.manager.complete(task.id);
  const review = await h.manager.review(task.id), before = await git(h.workspace, "rev-parse", "HEAD"), index = await readFile(path.join(h.workspace, ".git/index"));
  const lock = path.join(h.workspace, ".git/HEAD.lock"); await writeFile(lock, "another Git operation\n");
  await expect(h.manager.merge(task.id, { reviewHash: review.reviewHash, mode: "merge", keep: true })).rejects.toThrow(/Git|transaction|reference/i);
  expect(await readFile(lock, "utf8")).toBe("another Git operation\n");
  expect(await git(h.workspace, "rev-parse", "HEAD")).toBe(before);
  expect(await readFile(path.join(h.workspace, ".git/index"))).toEqual(index);
  expect(existsSync(path.join(h.workspace, ".git/index.lock"))).toBe(false);
  expect(await readFile(path.join(task.root!, "hello.txt"), "utf8")).toBe("recoverable task\n");
  expect((await h.manager.list()).find(record => record.id === task.id)?.status).toBe("failed");
  await unlink(lock);
  await h.manager.complete(task.id);
  const fresh = await h.manager.review(task.id);
  await h.manager.merge(task.id, { reviewHash: fresh.reviewHash, mode: "merge", keep: true });
  expect(await readFile(path.join(h.workspace, "hello.txt"), "utf8")).toBe("recoverable task\n");
}, 20_000);

it("keeps an active worker's source branch, index, directory and port claim", async () => {
  const h = await setup(), task = await h.manager.prepare({ spec: "recovery", task: "active" });
  await writeFile(path.join(task.root!, "hello.txt"), "active worker\n"); await h.manager.complete(task.id);
  const sourceHead = await git(task.root!, "rev-parse", "HEAD");
  const indexPath = (await git(task.root!, "rev-parse", "--git-path", "index")).trim(), index = await readFile(indexPath);
  await h.manager.close();
  const active = await WorktreeManager.open({ ...h.input, inUse: () => true }); cleanup.push(() => active.close());
  const review = await active.review(task.id), result = await active.merge(task.id, { reviewHash: review.reviewHash, mode: "squash", keep: false });
  expect(result.retained).toBe(true); expect(result.cleanupReason).toMatch(/active|worker|Core/i);
  expect(await git(task.root!, "rev-parse", "HEAD")).toBe(sourceHead);
  expect(await readFile(indexPath)).toEqual(index);
  expect((await active.list()).find(record => record.id === task.id)?.portBase).toBe(task.portBase);
  expect(await readFile(path.join(h.workspace, "hello.txt"), "utf8")).toBe("active worker\n");
});

it("does not overwrite an ignored destination file added independently", async () => {
  const h = await setup();
  await writeFile(path.join(h.workspace, ".gitignore"), "local.cache\n");
  await git(h.workspace, "add", ".gitignore"); await git(h.workspace, "commit", "-m", "Ignore fixture cache");
  const task = await h.manager.prepare({ spec: "recovery", task: "ignored" });
  await writeFile(path.join(task.root!, "local.cache"), "task file\n");
  await git(task.root!, "add", "-f", "local.cache"); await h.manager.complete(task.id);
  const review = await h.manager.review(task.id);
  await writeFile(path.join(h.workspace, "local.cache"), "user's ignored file\n");
  await expect(h.manager.merge(task.id, { reviewHash: review.reviewHash, mode: "merge", keep: false })).rejects.toThrow(/ignored|untracked|overwrite/i);
  expect(await readFile(path.join(h.workspace, "local.cache"), "utf8")).toBe("user's ignored file\n");
  expect(await readFile(path.join(task.root!, "local.cache"), "utf8")).toBe("task file\n");
});
