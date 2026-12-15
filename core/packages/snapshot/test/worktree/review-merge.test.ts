import { existsSync } from "node:fs";
import { mkdir, readFile, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { WorktreeManager } from "../../src/worktree/manager.ts";
import { fixture, git } from "./fixture.ts";

const cleanup: (() => Promise<void>)[] = [];
const globFilename = "hello[1].txt";
const pathspecFilenames = process.platform === "win32" ? [globFilename] : [":(exclude)hello.txt", globFilename];
afterEach(async () => { for (const dispose of cleanup.splice(0).reverse()) await dispose(); });
async function setup() { const h = await fixture(); cleanup.push(() => h.dispose()); return h; }
async function changed(h: Awaited<ReturnType<typeof fixture>>, label = "one") {
  const task = await h.manager.prepare({ spec: "review", task: label });
  await writeFile(path.join(task.root!, "hello.txt"), `task ${label}\n`);
  await h.manager.complete(task.id); return task;
}

describe("exact worktree reviews and local merges", () => {
  it("reviews working and new Unicode paths without changing either index or the original object store", async () => {
    const h = await setup(), task = await changed(h);
    const filename = process.platform === "win32" ? "new café file.txt" : "new café\nfile.txt";
    await writeFile(path.join(task.root!, filename), "new content\n");
    const [indexPath, destinationBefore, objects, head] = await Promise.all([
      git(task.root!, "rev-parse", "--git-path", "index"),
      readFile(path.join(h.workspace, ".git/index")),
      git(h.workspace, "count-objects", "-v"),
      git(h.workspace, "rev-parse", "HEAD"),
    ]);
    const sourceIndex = indexPath.trim(), sourceBefore = await readFile(sourceIndex);
    const review = await h.manager.review(task.id);
    expect(review.canMerge).toBe(true); expect(review.conflicts).toEqual([]);
    expect(review.files.map(file => file.path).sort()).toEqual(["hello.txt", filename].sort());
    expect(review.patch).toContain("+task one"); expect(review.patch).toContain("+new content");
    expect(review.reviewHash).toMatch(/^[a-f0-9]{64}$/);
    const [sourceAfter, destinationAfter, objectsAfter, headAfter] = await Promise.all([
      readFile(sourceIndex),
      readFile(path.join(h.workspace, ".git/index")),
      git(h.workspace, "count-objects", "-v"),
      git(h.workspace, "rev-parse", "HEAD"),
    ]);
    expect(sourceAfter).toEqual(sourceBefore);
    expect(destinationAfter).toEqual(destinationBefore);
    expect(objectsAfter).toBe(objects);
    expect(headAfter).toBe(head);
    expect((await h.manager.review(task.id)).reviewHash).toBe(review.reviewHash);
  });

  it("keeps Git patch text and binary flags when reviewing mixed files", async () => {
    const h = await setup(), task = await changed(h);
    const root = task.root!;
    await Promise.all([
      writeFile(path.join(root, "binary.dat"), Buffer.from([0, 1, 2])),
      git(root, "config", "core.abbrev", "10"),
    ]);
    await git(root, "add", "hello.txt", "binary.dat");
    const patch = await git(root, "diff", "--cached", "--no-ext-diff", "--no-textconv", "--no-renames", "--no-color", "--src-prefix=a/", "--dst-prefix=b/");

    const review = await h.manager.review(task.id);
    expect(review.patch).toBe(patch);
    expect(review.files.map(({ path, binary }) => ({ path, binary }))).toEqual([
      { path: "binary.dat", binary: true },
      { path: "hello.txt", binary: false },
    ]);
  });

  it("reviews a tracked deletion and omits a staged addition removed from the working tree", async () => {
    const h = await setup(), task = await changed(h);
    const root = task.root!;
    const transient = path.join(root, "transient.txt");
    await Promise.all([unlink(path.join(root, "hello.txt")), writeFile(transient, "discarded addition\n")]);
    await git(root, "add", "transient.txt");
    await unlink(transient);

    const review = await h.manager.review(task.id);
    expect(review.files.map(({ path, status }) => ({ path, status }))).toEqual([{ path: "hello.txt", status: "D" }]);
    expect(review.patch).toContain("-original");
    expect(await readFile(path.join(h.workspace, "hello.txt"), "utf8")).toBe("original\n");
  });

  it("merges the reviewed working tree with two parents and keeps the source when requested", async () => {
    const h = await setup(), task = await changed(h), review = await h.manager.review(task.id);
    const result = await h.manager.merge(task.id, { reviewHash: review.reviewHash, mode: "merge", keep: true });
    expect(result.retained).toBe(true); expect(existsSync(task.root!)).toBe(true);
    const [head, parents, content, destinationStatus, sourceStatus, records] = await Promise.all([
      git(h.workspace, "rev-parse", "HEAD"),
      git(h.workspace, "rev-list", "--parents", "-n", "1", "HEAD"),
      readFile(path.join(h.workspace, "hello.txt"), "utf8"),
      git(h.workspace, "status", "--porcelain"),
      git(task.root!, "status", "--porcelain"),
      h.manager.list(),
    ]);
    expect(head.trim()).toBe(result.commit);
    expect(parents.trim().split(" ")).toHaveLength(3);
    expect(content).toBe("task one\n");
    expect(destinationStatus).toBe("");
    expect(sourceStatus).toBe("");
    expect(records.find(record => record.id === task.id)?.status).toBe("merged");
  });

  it("squashes into one parent and removes only the clean owned worktree and branch", async () => {
    const h = await setup(), task = await changed(h), review = await h.manager.review(task.id);
    const result = await h.manager.merge(task.id, { reviewHash: review.reviewHash, mode: "squash", keep: false });
    expect(result.retained).toBe(false); expect(result.cleanupReason).toBeNull();
    expect(existsSync(task.root!)).toBe(false);
    expect((await git(h.workspace, "rev-list", "--parents", "-n", "1", "HEAD")).trim().split(" ")).toHaveLength(2);
    expect(await git(h.workspace, "branch", "--list", task.branch)).toBe("");
    expect(await readFile(path.join(h.workspace, "hello.txt"), "utf8")).toBe("task one\n");
    expect((await h.manager.list()).find(record => record.id === task.id)?.portBase).toBeNull();
  });

  it("refuses a dirty destination and preserves the user's contents and source branch", async () => {
    const h = await setup(), task = await changed(h), sourceHead = await git(task.root!, "rev-parse", "HEAD");
    await writeFile(path.join(h.workspace, "hello.txt"), "user destination edit\n");
    const review = await h.manager.review(task.id); expect(review.canMerge).toBe(false);
    await expect(h.manager.merge(task.id, { reviewHash: review.reviewHash, mode: "merge", keep: true })).rejects.toThrow(/dirty|clean|destination/i);
    expect(await readFile(path.join(h.workspace, "hello.txt"), "utf8")).toBe("user destination edit\n");
    expect(await git(task.root!, "rev-parse", "HEAD")).toBe(sourceHead);
  });

  it("invalidates a review when the task changes", async () => {
    const h = await setup(), task = await changed(h), review = await h.manager.review(task.id), before = await git(h.workspace, "rev-parse", "HEAD");
    await writeFile(path.join(task.root!, "hello.txt"), "unreviewed change\n");
    await expect(h.manager.merge(task.id, { reviewHash: review.reviewHash, mode: "merge", keep: false })).rejects.toThrow(/stale|review|changed/i);
    expect(await git(h.workspace, "rev-parse", "HEAD")).toBe(before);
    expect(await readFile(path.join(task.root!, "hello.txt"), "utf8")).toBe("unreviewed change\n");
  });

  it("invalidates a review when the destination advances", async () => {
    const h = await setup(), task = await changed(h), review = await h.manager.review(task.id);
    await writeFile(path.join(h.workspace, "user.txt"), "unrelated user commit\n");
    await git(h.workspace, "add", "user.txt"); await git(h.workspace, "commit", "-m", "User commit");
    const before = await git(h.workspace, "rev-parse", "HEAD");
    await expect(h.manager.merge(task.id, { reviewHash: review.reviewHash, mode: "merge", keep: true })).rejects.toThrow(/stale|review|changed/i);
    expect(await git(h.workspace, "rev-parse", "HEAD")).toBe(before);
    expect(await readFile(path.join(h.workspace, "user.txt"), "utf8")).toBe("unrelated user commit\n");
  });

  it("does not merge into a different destination branch at the same commit", async () => {
    const h = await setup(), task = await changed(h), review = await h.manager.review(task.id);
    await git(h.workspace, "switch", "-c", "user-branch");
    const before = await git(h.workspace, "rev-parse", "HEAD");
    await expect(h.manager.merge(task.id, { reviewHash: review.reviewHash, mode: "merge", keep: false })).rejects.toThrow(/stale|review|branch|changed/i);
    expect(await git(h.workspace, "rev-parse", "HEAD")).toBe(before);
    expect((await git(h.workspace, "branch", "--show-current")).trim()).toBe("user-branch");
    expect(await readFile(path.join(h.workspace, "hello.txt"), "utf8")).toBe("original\n");
  });

  it("reports destination conflicts before changing either tree", async () => {
    const h = await setup(), task = await changed(h);
    await writeFile(path.join(h.workspace, "hello.txt"), "destination commit\n");
    await git(h.workspace, "add", "hello.txt"); await git(h.workspace, "commit", "-m", "Competing destination change");
    const before = await git(h.workspace, "rev-parse", "HEAD"), review = await h.manager.review(task.id);
    expect(review.conflicts).toEqual(["hello.txt"]); expect(review.canMerge).toBe(false);
    await expect(h.manager.merge(task.id, { reviewHash: review.reviewHash, mode: "merge", keep: false })).rejects.toThrow(/conflict/i);
    expect(await git(h.workspace, "rev-parse", "HEAD")).toBe(before);
    expect(await readFile(path.join(task.root!, "hello.txt"), "utf8")).toBe("task one\n");
  });

  it("names overlapping paths in sibling tasks without claiming they are completed", async () => {
    const h = await setup(), first = await changed(h, "first"), sibling = await h.manager.prepare({ spec: "review", task: "sibling" });
    await writeFile(path.join(sibling.root!, "hello.txt"), "sibling work\n");
    const review = await h.manager.review(first.id);
    expect(review.overlaps).toContainEqual({ id: sibling.id, paths: ["hello.txt"] });
    expect((await h.manager.list()).find(record => record.id === sibling.id)?.status).toBe("ready");
  });

  it.each(pathspecFilenames)("treats the pathspec-like filename %j as a literal path", async filename => {
    const h = await setup(), task = await changed(h);
    const globMatch = "hello1.txt";
    if (filename === globFilename) {
      // A wildcard pathspec could force-add this ignored match to the reviewed changes.
      const info = path.join(h.workspace, ".git", "info");
      await mkdir(info, { recursive: true });
      await writeFile(path.join(info, "exclude"), `${globMatch}\n`);
      await writeFile(path.join(task.root!, globMatch), "ignored content\n");
    }
    await writeFile(path.join(task.root!, filename), "literal file\n");
    const review = await h.manager.review(task.id);
    expect(review.files.map(file => file.path)).toEqual(expect.arrayContaining(["hello.txt", filename]));
    expect(review.files).toHaveLength(2);
    await h.manager.merge(task.id, { reviewHash: review.reviewHash, mode: "squash", keep: true });
    expect(await readFile(path.join(h.workspace, filename), "utf8")).toBe("literal file\n");
    expect(await readFile(path.join(h.workspace, "hello.txt"), "utf8")).toBe("task one\n");
    if (filename === globFilename) {
      expect(existsSync(path.join(h.workspace, globMatch))).toBe(false);
      expect(await readFile(path.join(task.root!, globMatch), "utf8")).toBe("ignored content\n");
    }
  });

  it("retains ignored user files after a successful merge", async () => {
    const h = await setup(), task = await changed(h);
    await writeFile(path.join(task.root!, ".gitignore"), "private.cache\n");
    await writeFile(path.join(task.root!, "private.cache"), "user cache\n");
    const review = await h.manager.review(task.id);
    const result = await h.manager.merge(task.id, { reviewHash: review.reviewHash, mode: "merge", keep: false });
    expect(result.retained).toBe(true); expect(result.cleanupReason).toMatch(/ignored|extra|untracked/i);
    expect(await readFile(path.join(task.root!, "private.cache"), "utf8")).toBe("user cache\n");
    expect(await readFile(path.join(h.workspace, "hello.txt"), "utf8")).toBe("task one\n");
  });

  it("refuses excluded task changes before previewing their contents", async () => {
    const h = await setup(), task = await changed(h); await h.manager.close();
    const restricted = await WorktreeManager.open({ ...h.input, readAllowed: file => file !== path.join(h.workspace, "hello.txt") });
    cleanup.push(() => restricted.close());
    await expect(restricted.review(task.id)).rejects.toThrow(/excluded|read|admi/i);
    expect(await readFile(path.join(h.workspace, "hello.txt"), "utf8")).toBe("original\n");
  });

  it("removes a retained merged task only while its exact reviewed state remains clean", async () => {
    const h = await setup(), task = await changed(h), review = await h.manager.review(task.id);
    await h.manager.merge(task.id, { reviewHash: review.reviewHash, mode: "merge", keep: true });
    const removal = await h.manager.review(task.id);
    await writeFile(path.join(task.root!, "new-user-file.txt"), "retain me\n");
    await expect(h.manager.remove(task.id, { reviewHash: removal.reviewHash })).rejects.toThrow(/stale|changed|unmerged|review/i);
    expect(await readFile(path.join(task.root!, "new-user-file.txt"), "utf8")).toBe("retain me\n");
    expect(existsSync(task.root!)).toBe(true);
  });
});
