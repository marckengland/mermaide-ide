import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { preparedBranchDelete } from "../../src/worktree/ref-transaction.ts";
import { fixture, git } from "./fixture.ts";

const closes: (() => Promise<void>)[] = [];
afterEach(async () => { for (const close of closes.splice(0).reverse()) await close(); });

it("deletes only the expected direct branch through a prepared no-dereference transaction", async () => {
  const h = await fixture(); closes.push(() => h.dispose());
  const oldHead = (await git(h.workspace, "rev-parse", "HEAD")).trim(); await git(h.workspace, "branch", "owned-task", oldHead);
  await preparedBranchDelete({ workspace: h.workspace, gitDir: path.join(h.workspace, ".git"), originalObjects: path.join(h.workspace, ".git/objects"), expectedBranch: "owned-task", oldHead });
  expect(await git(h.workspace, "for-each-ref", "--format=%(refname)", "refs/heads/owned-task")).toBe("");
  expect((await git(h.workspace, "rev-parse", "HEAD")).trim()).toBe(oldHead);
});

it("preserves an alias itself and its target when the deletion's expected SHA still matches", async () => {
  const h = await fixture(); closes.push(() => h.dispose());
  const oldHead = (await git(h.workspace, "rev-parse", "HEAD")).trim(); await git(h.workspace, "branch", "user-target", oldHead);
  await git(h.workspace, "symbolic-ref", "refs/heads/owned-task", "refs/heads/user-target");
  await expect(preparedBranchDelete({ workspace: h.workspace, gitDir: path.join(h.workspace, ".git"), originalObjects: path.join(h.workspace, ".git/objects"), expectedBranch: "owned-task", oldHead })).rejects.toThrow(/symbolic|direct|branch/i);
  expect((await git(h.workspace, "symbolic-ref", "--no-recurse", "refs/heads/owned-task")).trim()).toBe("refs/heads/user-target");
  expect((await git(h.workspace, "rev-parse", "refs/heads/user-target")).trim()).toBe(oldHead);
});
