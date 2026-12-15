import { lstat, mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import path from "node:path";
import { contained, WorktreeGit } from "./git.ts";
import { readBytes } from "./files.ts";
import { digest } from "./index-lease.ts";
import { WorktreeError, type WorktreeFile, type WorktreeRecord, type WorktreeReview } from "./types.ts";
import { GIT_OUTPUT_LIMIT, type GitOptions } from "./process.ts";

const SHA = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const changed = ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--no-renames"] as const;
const diffFlags = ["--no-ext-diff", "--no-textconv", "--no-renames"] as const;
const missing = (error: unknown): boolean => error instanceof Error && "code" in error && error.code === "ENOENT";

function names(value: string): string[] {
  const result = value.split("\0").filter(Boolean);
  if (result.length > 500 || Buffer.byteLength(result.join("\0")) > 64 * 1024 || result.some(file => file.includes("\ufffd") || path.isAbsolute(file) || file.split("/").some(part => part === ".." || part === "." || part === ""))) throw new WorktreeError("unsafe", "The task has unsupported paths or exceeds the bounded review file limit.");
  return result;
}
function statusNames(value: string): string[] {
  const entries = value.split("\0").filter(Boolean);
  if (entries.some(entry => entry.length < 4 || entry[2] !== " ")) throw new WorktreeError("unsafe", "Git returned an unsupported task status.");
  return names(entries.map(entry => entry.slice(3)).join("\0"));
}

export async function changedTaskPaths(git: WorktreeGit, record: WorktreeRecord): Promise<readonly string[]> {
  const head = await git.head(record);
  const committed = names((await git.run(["diff", ...diffFlags, "--name-only", "-z", record.base, head], record)).stdout);
  const working = statusNames((await git.run(changed, record)).stdout);
  return [...new Set([...committed, ...working])].sort();
}

async function admitPaths(git: WorktreeGit, record: WorktreeRecord, files: readonly string[], allowed: (file: string) => boolean | Promise<boolean>): Promise<void> {
  if (!record.root) throw new WorktreeError("unsafe", "The task has no owned worktree directory.");
  let bytes = 0;
  for (const relative of names(files.join("\0"))) {
    const actual = path.resolve(record.root, relative), original = path.resolve(git.workspace, relative);
    if (!contained(record.root, actual) || !contained(git.workspace, original) || !(await allowed(original))) throw new WorktreeError("unsafe", "A changed task path is excluded from read admission.");
    const stat = await lstat(actual).catch((error: unknown) => { if (missing(error)) return null; throw error; });
    if (stat) {
      if (!stat.isFile() || stat.isSymbolicLink() || await realpath(actual) !== actual || stat.size > 8 * 1024 * 1024) throw new WorktreeError("unsafe", "Changed task files must be regular, contained files within the review size limit.");
      bytes += stat.size;
      if (bytes > 16 * 1024 * 1024) throw new WorktreeError("unsafe", "The changed task files exceed the review byte limit.");
    } else {
      let parent = path.dirname(actual);
      while (parent !== record.root) {
        const parentStat = await lstat(parent).catch((error: unknown) => { if (missing(error)) return null; throw error; });
        if (parentStat) break;
        parent = path.dirname(parent);
      }
      if (await realpath(parent) !== parent || !contained(record.root, parent)) throw new WorktreeError("unsafe", "A removed task file has an escaping or linked parent.");
    }
  }
}

function reviewDiff(output: string): { files: WorktreeFile[]; patch: string } {
  if (!output) return { files: [], patch: "" };
  // With renames disabled, both raw entries and numstat records have nonempty paths.
  // Git separates those NUL-terminated records from the unchanged patch with an extra NUL.
  const separator = output.indexOf("\0\0");
  if (separator < 0) throw new WorktreeError("unsafe", "Git returned an unsupported review diff.");
  const patch = output.slice(separator + 2);
  if (Buffer.byteLength(patch) > GIT_OUTPUT_LIMIT) throw new WorktreeError("unsafe", "The review patch exceeds the inspection limit.");

  const entries = output.slice(0, separator).split("\0");
  const raw: Omit<WorktreeFile, "binary">[] = [];
  let index = 0;
  for (; entries[index]?.startsWith(":"); index += 2) {
    const metadata = /^:(\d{6}) (\d{6}) ([a-f0-9]{40}|[a-f0-9]{64}) ([a-f0-9]{40}|[a-f0-9]{64}) ([AMDT])$/.exec(entries[index]!);
    const file = entries[index + 1];
    if (!metadata || !file || [metadata[1], metadata[2]].some(mode => !["000000", "100644", "100755"].includes(mode!))) throw new WorktreeError("unsafe", "The review contains an unsupported Git file type.");
    raw.push({ path: file, status: metadata[5]!, beforeMode: metadata[1]!, afterMode: metadata[2]!, before: metadata[3]!, after: metadata[4]! });
  }
  names(raw.map(file => file.path).join("\0"));
  if (entries.length - index !== raw.length) throw new WorktreeError("unsafe", "Git returned incomplete review statistics.");
  const statistics = new Map<string, boolean>();
  for (const entry of entries.slice(index)) {
    const stat = /^(\d+\t\d+|-\t-)\t([\s\S]+)$/.exec(entry);
    if (!stat || statistics.has(stat[2]!)) throw new WorktreeError("unsafe", "Git returned unsupported review statistics.");
    statistics.set(stat[2]!, stat[1] === "-\t-");
  }
  const files = raw.map(file => {
    const binary = statistics.get(file.path);
    if (binary === undefined) throw new WorktreeError("unsafe", "Git returned statistics for a different review path.");
    return { ...file, binary };
  }).sort((left, right) => left.path.localeCompare(right.path));
  return { files, patch };
}

export interface CapturedWorktreeReview {
  readonly review: WorktreeReview;
  readonly sourceCommit: string;
  readonly mergedTree: string;
  readonly indexFile: string;
  readonly directory: string;
  dispose(): Promise<void>;
}

async function collectReviewInputs<A, B>(first: Promise<A>, second: Promise<B>): Promise<[A, B]> {
  // Let both operations finish before releasing ownership or removing the scratch directory.
  const [left, right] = await Promise.allSettled([first, second]);
  if (left.status === "rejected") throw left.reason;
  if (right.status === "rejected") throw right.reason;
  return [left.value, right.value];
}

export async function captureReview(input: { readonly git: WorktreeGit; readonly record: WorktreeRecord; readonly records: readonly WorktreeRecord[]; readonly directory: string; readonly readAllowed: (file: string) => boolean | Promise<boolean>; readonly publishObjects?: boolean }): Promise<CapturedWorktreeReview> {
  const { git, record } = input;
  if (!record.root || !record.ownsBranch || !record.ownsDirectory || !["in_review", "merged"].includes(record.status)) throw new WorktreeError("conflict", "Complete the owned task before requesting its review.");
  const temporary = await mkdtemp(path.join(input.directory, "review-"));
  const dispose = () => rm(temporary, { recursive: true, force: true });
  try {
    const indexFile = path.join(temporary, "index");
    const readSource = () => collectReviewInputs(
      git.head(record),
      git.run(changed, record).then(({ stdout }) => stdout),
    );
    const sourceState = async () => {
      const metadata = await git.metadata(record);
      const sourceIndexHash = digest(await readBytes(path.join(metadata, "index")));
      const [sourceHead, originalStatus] = await readSource();
      const committed = record.base === sourceHead ? [] : names((await git.run(["diff", ...diffFlags, "--name-only", "-z", record.base, sourceHead], record)).stdout);
      return { metadata, sourceIndexHash, sourceHead, originalStatus, committed };
    };
    const destinationState = async () => {
      const destinationIndexHash = digest(await readBytes(path.join(git.gitDir, "index")));
      const [destinationHead, branch] = await collectReviewInputs(
        git.head(),
        git.run(["symbolic-ref", "--quiet", "--short", "--no-recurse", "HEAD"], undefined, { expectedCodes: [1] }),
      );
      const destinationBranch = branch.stdout.trim();
      if (destinationBranch) await git.directBranch(destinationBranch);
      return { destinationIndexHash, destinationHead, destinationBranch };
    };
    const [{ metadata, sourceIndexHash, sourceHead, originalStatus, committed }, { destinationIndexHash, destinationHead, destinationBranch }] = await collectReviewInputs(sourceState(), destinationState());
    const working = statusNames(originalStatus);
    await admitPaths(git, record, [...new Set([...committed, ...working])], input.readAllowed);
    const objectDirectory = input.publishObjects ? undefined : path.join(temporary, "objects");
    if (objectDirectory) await mkdir(objectDirectory, { mode: 0o700 });
    const options: GitOptions = { indexFile, ...(objectDirectory ? { objectDirectory } : {}), deterministicCommit: !input.publishObjects };
    await git.run(["read-tree", sourceHead], record, options);
    const missingPaths: string[] = [];
    const add: string[] = [];
    for (const file of working) {
      try { await lstat(path.join(record.root, file)); add.push(file); }
      catch (error: unknown) { if (!missing(error)) throw error; missingPaths.push(file); }
    }
    // Stage deletions of files present in the scratch index. An absent, untracked path has nothing to stage.
    if (missingPaths.length) add.push(...names((await git.run(["ls-tree", "-r", "--name-only", "-z", sourceHead, "--", ...missingPaths], record)).stdout));
    if (add.length) await git.run(["add", "-A", "-f", "--", ...add], record, options);
    const taskTree = (await git.run(["write-tree"], record, options)).stdout.trim();
    if (!SHA.test(taskTree)) throw new WorktreeError("unsafe", "Git returned an invalid task tree.");
    const sameWorking = await git.run(["diff", ...diffFlags, "--quiet", "--exit-code"], record, { ...options, expectedCodes: [1] });
    if (sameWorking.code !== 0) throw new WorktreeError("conflict", "The task changed while its review was being captured.");
    const [currentHead, currentStatus] = await readSource();
    if (currentHead !== sourceHead || currentStatus !== originalStatus || digest(await readBytes(path.join(metadata, "index"))) !== sourceIndexHash) throw new WorktreeError("conflict", "The task changed while its review was being captured.");
    const sourceCommit = (await git.run(["commit-tree", taskTree, "-p", sourceHead, "-m", `Task snapshot ${record.spec}/${record.task}`], record, options)).stdout.trim();
    if (!SHA.test(sourceCommit)) throw new WorktreeError("unsafe", "Git returned an invalid task snapshot.");
    const previewMerge = () => git.run(["merge-tree", "--write-tree", "--name-only", "-z", "--no-messages", destinationHead, sourceCommit], undefined, { ...options, expectedCodes: [1] });
    // Leave room for two copies of the bounded path list and the raw object IDs.
    const diffOptions = { ...options, maxBuffer: GIT_OUTPUT_LIMIT + 256 * 1024 };
    const generateDiff = () => git.run(["diff", ...diffFlags, "--raw", "--no-abbrev", "--numstat", "--patch", "-z", "--no-color", "--src-prefix=a/", "--dst-prefix=b/", record.base, taskTree], record, diffOptions);
    // The diff reads immutable trees. Overlap it with the merge only when new objects stay private.
    const [merged, diff] = objectDirectory
      ? await collectReviewInputs(previewMerge(), generateDiff())
      : [await previewMerge(), await generateDiff()];
    const mergeParts = merged.stdout.split("\0"), mergedTree = mergeParts.shift() ?? "";
    if (!SHA.test(mergedTree)) throw new WorktreeError("unsafe", "Git returned an invalid merge-tree result.");
    const conflicts = names(mergeParts.filter(Boolean).join("\0")).sort();
    const { files, patch } = reviewDiff(diff.stdout);
    const overlaps: { id: string; paths: readonly string[] }[] = [];
    const own = new Set(files.map(file => file.path));
    for (const sibling of input.records) if (sibling.id !== record.id && sibling.root && sibling.ownsBranch && ["ready", "in_review"].includes(sibling.status)) {
      const paths = (await changedTaskPaths(git, sibling)).filter(file => own.has(file));
      if (paths.length) overlaps.push({ id: sibling.id, paths });
    }
    const problems: string[] = [];
    if (!destinationBranch) problems.push("The destination must have a checked-out branch.");
    if ((await git.run(changed)).stdout !== "") problems.push("The destination is dirty; its index and working tree must be clean before merging.");
    if (merged.code === 1 || conflicts.length) problems.push("The destination has merge conflicts.");
    if (!files.length) problems.push("The task has no changes to merge.");
    if (record.status === "merged") problems.push("This task snapshot is already merged.");
    await admitPaths(git, record, files.map(file => file.path), input.readAllowed);
    if (await git.head() !== destinationHead || digest(await readBytes(path.join(git.gitDir, "index"))) !== destinationIndexHash) throw new WorktreeError("conflict", "The destination changed while the review was being captured.");
    const details = { id: record.id, base: record.base, sourceHead, taskTree, destinationHead, destinationBranch, sourceIndexHash, destinationIndexHash, files, patch, conflicts, overlaps, problems, canMerge: problems.length === 0 };
    const reviewHash = digest(JSON.stringify(details));
    return { review: { ...details, reviewHash }, sourceCommit, mergedTree, indexFile, directory: temporary, dispose };
  } catch (error: unknown) { await dispose(); throw error; }
}
