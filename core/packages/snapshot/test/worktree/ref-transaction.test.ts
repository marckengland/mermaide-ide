import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { WorktreeGit } from "../../src/worktree/git.ts";
import { fixture, git } from "./fixture.ts";

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => { for (const dispose of cleanup.splice(0).reverse()) await dispose(); });
async function setup() {
  const h = await fixture(); cleanup.push(() => h.dispose());
  const oldHead = (await git(h.workspace, "rev-parse", "HEAD")).trim();
  await git(h.workspace, "switch", "-c", "candidate");
  await writeFile(path.join(h.workspace, "candidate.txt"), "reviewed\n");
  await git(h.workspace, "add", "candidate.txt"); await git(h.workspace, "commit", "-m", "Reviewed fixture candidate");
  const newHead = (await git(h.workspace, "rev-parse", "HEAD")).trim();
  await git(h.workspace, "switch", "main");
  return { ...h, oldHead, newHead, port: new WorktreeGit(h.workspace, () => true) };
}

it("locks the exact destination branch while its checkout is applied", async () => {
  const h = await setup(); let blocked = false;
  await h.port.withHeadUpdate({ expectedBranch: "main", oldHead: h.oldHead, newHead: h.newHead }, async () => {
    await git(h.workspace, "switch", "candidate").catch(() => { blocked = true; });
    await h.port.run(["read-tree", "-u", "-m", h.oldHead, h.newHead]);
  });
  expect(blocked).toBe(true);
  expect((await git(h.workspace, "branch", "--show-current")).trim()).toBe("main");
  expect((await git(h.workspace, "rev-parse", "HEAD")).trim()).toBe(h.newHead);
  expect(await git(h.workspace, "status", "--porcelain")).toBe("");
  expect(await readFile(path.join(h.workspace, "candidate.txt"), "utf8")).toBe("reviewed\n");
});

it("rejects a same-commit branch switch before the checkout callback", async () => {
  const h = await setup(); await git(h.workspace, "switch", "-c", "different"); let called = false;
  await expect(h.port.withHeadUpdate({ expectedBranch: "main", oldHead: h.oldHead, newHead: h.newHead }, async () => { called = true; })).rejects.toThrow(/branch|changed/i);
  expect(called).toBe(false); expect((await git(h.workspace, "rev-parse", "HEAD")).trim()).toBe(h.oldHead);
  expect((await git(h.workspace, "branch", "--show-current")).trim()).toBe("different");
});

it("aborts the reference transaction when the callback refuses before writing", async () => {
  const h = await setup();
  await expect(h.port.withHeadUpdate({ expectedBranch: "main", oldHead: h.oldHead, newHead: h.newHead }, async () => { throw new Error("fixture refusal"); })).rejects.toThrow(/transaction|failed/i);
  expect((await git(h.workspace, "rev-parse", "HEAD")).trim()).toBe(h.oldHead);
  expect(await git(h.workspace, "status", "--porcelain")).toBe("");
  await git(h.workspace, "switch", "candidate");
  expect((await git(h.workspace, "branch", "--show-current")).trim()).toBe("candidate");
});
