import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { WorktreeGit } from "../../src/worktree/git.ts";
import { preparedHeadUpdate } from "../../src/worktree/ref-transaction.ts";
import { fixture, git } from "./fixture.ts";

const closes: (() => Promise<void>)[] = [];
afterEach(async () => { for (const close of closes.splice(0).reverse()) await close(); });
async function setup(options: Parameters<typeof fixture>[0] = {}) { const h = await fixture(options); closes.push(() => h.dispose()); return h; }
async function reviewed(h: Awaited<ReturnType<typeof setup>>) {
  const task = await h.manager.prepare({ spec: "refs", task: "1" });
  await writeFile(path.join(task.root!, "hello.txt"), "reviewed task\n"); await h.manager.complete(task.id);
  return { task, review: await h.manager.review(task.id) };
}

it("preserves a pre-existing dangling symbolic task ref and never creates its target", async () => {
  const h = await setup(), ref = "refs/heads/mermaide/refs/dangling", target = "refs/heads/user-branch";
  await git(h.workspace, "symbolic-ref", ref, target);
  await expect(h.manager.prepare({ spec: "refs", task: "dangling" })).rejects.toThrow(/exists|owned|symbolic/i);
  expect((await git(h.workspace, "symbolic-ref", "--no-recurse", ref)).trim()).toBe(target);
  expect(await git(h.workspace, "for-each-ref", "--format=%(refname)", target)).toBe("");
  expect(await h.manager.list()).toEqual([]);
});

it("rejects a dangling symbolic ref introduced while a task waits in the queue", async () => {
  const h = await setup(); await h.manager.configure({ concurrency: 1, basePort: 3000 });
  const first = await h.manager.prepare({ spec: "queued", task: "1" }), queued = await h.manager.prepare({ spec: "queued", task: "2" });
  const target = "refs/heads/user-branch"; await git(h.workspace, "symbolic-ref", `refs/heads/${queued.branch}`, target);
  await h.manager.complete(first.id);
  const failed = (await h.manager.list()).find(task => task.id === queued.id)!;
  expect(failed.status).toBe("failed"); expect(failed.ownsBranch).toBe(false);
  expect(await git(h.workspace, "for-each-ref", "--format=%(refname)", target)).toBe("");
  expect((await git(h.workspace, "symbolic-ref", "--no-recurse", `refs/heads/${queued.branch}`)).trim()).toBe(target);
  await expect(h.manager.remove(queued.id)).rejects.toThrow(/unmerged|resources|owned/i);
});

it("refuses an unchanged-SHA task alias after review without advancing an unrelated branch", async () => {
  const h = await setup(), { task, review } = await reviewed(h), head = (await git(h.workspace, "rev-parse", "HEAD")).trim();
  await git(h.workspace, "branch", "user-branch", head); await git(h.workspace, "symbolic-ref", `refs/heads/${task.branch}`, "refs/heads/user-branch");
  await expect(h.manager.merge(task.id, { reviewHash: review.reviewHash, mode: "merge", keep: true })).rejects.toThrow(/symbolic|direct|ownership|branch/i);
  expect((await git(h.workspace, "rev-parse", "refs/heads/user-branch")).trim()).toBe(head);
  expect((await git(h.workspace, "rev-parse", "HEAD")).trim()).toBe(head);
  expect(await readFile(path.join(h.workspace, "hello.txt"), "utf8")).toBe("original\n"); expect(existsSync(task.root!)).toBe(true);
});

it("checks the prepared HEAD transaction's branch is direct before running its operation", async () => {
  const h = await setup(), oldHead = (await git(h.workspace, "rev-parse", "HEAD")).trim();
  const next = (await git(h.workspace, "commit-tree", "HEAD^{tree}", "-p", oldHead, "-m", "Authored fixture next commit")).trim();
  await git(h.workspace, "branch", "user-branch", oldHead); await git(h.workspace, "symbolic-ref", "refs/heads/main", "refs/heads/user-branch");
  const marker = path.join(h.workspace, "operation-must-not-run");
  await expect(preparedHeadUpdate({ workspace: h.workspace, gitDir: path.join(h.workspace, ".git"), originalObjects: path.join(h.workspace, ".git/objects"), expectedBranch: "main", oldHead, newHead: next }, () => writeFile(marker, "unsafe operation"))).rejects.toThrow(/symbolic|direct|branch/i);
  expect(existsSync(marker)).toBe(false); expect((await git(h.workspace, "rev-parse", "refs/heads/user-branch")).trim()).toBe(oldHead);
});

it("retains a merged task whose branch was redirected rather than deleting the user's target", async () => {
  const h = await setup(), { task, review } = await reviewed(h);
  await h.manager.merge(task.id, { reviewHash: review.reviewHash, mode: "squash", keep: true });
  const source = (await git(h.workspace, "rev-parse", `refs/heads/${task.branch}`)).trim();
  await git(h.workspace, "branch", "user-branch", source); await git(h.workspace, "symbolic-ref", `refs/heads/${task.branch}`, "refs/heads/user-branch");
  await expect(h.manager.review(task.id)).rejects.toThrow(/symbolic|direct|branch/i);
  expect((await git(h.workspace, "rev-parse", "refs/heads/user-branch")).trim()).toBe(source); expect(existsSync(task.root!)).toBe(true);
});

it("overrides external diff ordering without reading its unadmitted file", async () => {
  const h = await setup(), external = path.join(h.root, "outside-order");
  for (const name of ["a.txt", "z.txt"]) await writeFile(path.join(h.workspace, name), "before\n");
  await git(h.workspace, "add", "a.txt", "z.txt"); await git(h.workspace, "commit", "-m", "Authored ordered files");
  for (const name of ["a.txt", "z.txt"]) await writeFile(path.join(h.workspace, name), "after\n");
  await writeFile(external, "z.txt\na.txt\n"); await git(h.workspace, "config", "diff.orderFile", external);
  const admitted: string[] = [], access = new WorktreeGit(h.workspace, file => { admitted.push(file); return file !== external; });
  const diff = await access.run(["diff", "--no-ext-diff", "--no-textconv", "--name-only"]);
  expect(diff.stdout.trim().split("\n")).toEqual(["a.txt", "z.txt"]); expect(admitted).not.toContain(external);
});

it("cancels a resource-free failed preparation and allows the same task identity to retry", async () => {
  let reads = 0;
  const h = await setup({ projectPorts: () => { if (++reads === 2) throw new Error("Transient project read failure"); return {}; } });
  const failed = await h.manager.prepare({ spec: "retry", task: "1" });
  expect(failed).toMatchObject({ status: "failed", root: null, ownsBranch: false, ownsDirectory: false });
  expect(await h.manager.remove(failed.id)).toEqual({ removed: true, reason: null });
  expect((await h.manager.prepare({ spec: "retry", task: "1" })).status).toBe("ready");
});
