import { lstat, writeFile } from "node:fs/promises";
import path from "node:path";
import { WorktreeGit } from "./git.ts";
import { readBytes } from "./files.ts";
import { IndexLease } from "./index-lease.ts";
import { WorktreeError, type WorktreeMergeReceipt, type WorktreeRecord } from "./types.ts";
import type { CapturedWorktreeReview } from "./review.ts";

const SHA = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const status = ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--no-renames"] as const;
export async function mergeReceipt(git: WorktreeGit, record: WorktreeRecord, capture: CapturedWorktreeReview, mode: "merge" | "squash"): Promise<WorktreeMergeReceipt> {
  const parents = ["-p", capture.review.destinationHead, ...(mode === "merge" ? ["-p", capture.sourceCommit] : [])];
  const commit = (await git.run(["commit-tree", capture.mergedTree, ...parents, "-m", `${mode === "merge" ? "Merge" : "Squash"} task ${record.spec}/${record.task}`])).stdout.trim();
  if (!SHA.test(commit)) throw new WorktreeError("unsafe", "Git returned an invalid reviewed merge commit.");
  return { sourceCommit: capture.sourceCommit, sourceTree: capture.review.taskTree, commit, destinationBranch: capture.review.destinationBranch, destinationHead: capture.review.destinationHead, reviewHash: capture.review.reviewHash };
}

async function preserveUntracked(git: WorktreeGit, receipt: WorktreeMergeReceipt): Promise<void> {
  const value = (await git.run(["diff", "--no-ext-diff", "--no-textconv", "--no-renames", "--name-only", "--diff-filter=A", "-z", receipt.destinationHead, receipt.commit])).stdout;
  for (const relative of value.split("\0").filter(Boolean)) {
    const parts = relative.split("/"); let current = git.workspace;
    if (path.isAbsolute(relative) || parts.some(part => part === ".." || part === "." || !part)) throw new WorktreeError("unsafe", "The merge contains an unsafe destination path.");
    for (let index = 0; index < parts.length; index++) {
      current = path.join(current, parts[index]!);
      const stat = await lstat(current).catch((error: unknown) => { if (error instanceof Error && "code" in error && error.code === "ENOENT") return null; throw error; });
      if (!stat) break;
      if (stat.isSymbolicLink() || index === parts.length - 1 || !stat.isDirectory()) throw new WorktreeError("conflict", "A new task path would overwrite an untracked or ignored destination file.");
    }
  }
}

export async function mergeDestination(git: WorktreeGit, capture: CapturedWorktreeReview, receipt: WorktreeMergeReceipt, validate: () => Promise<void>): Promise<void> {
  const index = path.join(await git.metadata(), "index"), lease = await IndexLease.acquire(index, capture.review.destinationIndexHash);
  const scratch = path.join(capture.directory, "destination-index");
  let checkoutStarted = false, checkoutComplete = false;
  try {
    await writeFile(scratch, lease.original, { flag: "wx", mode: 0o600 });
    await writeFile(path.join(capture.directory, "destination-index-before"), lease.original, { flag: "wx", mode: 0o600 });
    await git.withHeadUpdate({ expectedBranch: receipt.destinationBranch, oldHead: receipt.destinationHead, newHead: receipt.commit }, async () => {
      await validate();
      if ((await git.run(status)).stdout !== "") throw new WorktreeError("conflict", "The destination is dirty; merge requires a clean index and working tree.");
      await preserveUntracked(git, receipt);
      checkoutStarted = true;
      await git.run(["read-tree", "-u", "-m", receipt.destinationHead, receipt.commit], undefined, { indexFile: scratch });
      checkoutComplete = true;
      await lease.publish(await readBytes(scratch));
    }, async () => {
      if (checkoutStarted && !checkoutComplete) throw new WorktreeError("unavailable", "The interrupted checkout needs review; current files were retained.");
      if (checkoutComplete) {
        await git.run(["read-tree", "-u", "-m", receipt.commit, receipt.destinationHead], undefined, { indexFile: scratch });
        await lease.publish(lease.original);
      }
    });
  } finally { await lease.release(); }
}

/** Align only the still-reviewed task index/ref. No source working files are rewritten. */
export async function alignSource(git: WorktreeGit, record: WorktreeRecord, capture: CapturedWorktreeReview): Promise<void> {
  const index = path.join(await git.metadata(record), "index"), lease = await IndexLease.acquire(index, capture.review.sourceIndexHash);
  let published = false;
  try {
    await git.withHeadUpdate({ expectedBranch: record.branch, oldHead: capture.review.sourceHead, newHead: capture.sourceCommit }, async () => {
      const difference = await git.run(["diff", "--no-ext-diff", "--no-textconv", "--quiet", "--exit-code"], record, { indexFile: capture.indexFile, expectedCodes: [1] });
      if (difference.code !== 0) throw new WorktreeError("conflict", "The task changed after merge; its current files were retained.");
      await lease.publish(await readBytes(capture.indexFile)); published = true;
    }, async () => { if (published) await lease.publish(lease.original); }, record);
  } finally { await lease.release(); }
}
