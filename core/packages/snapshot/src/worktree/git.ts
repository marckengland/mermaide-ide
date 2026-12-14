import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat, readdir, realpath } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { WorktreeError, type WorktreeRecord } from "./types.ts";
import type { WindowsDirectoryAcl } from "./windows-acl.ts";
import { smallFile } from "./files.ts";
import { GIT_OUTPUT_LIMIT, gitInvocation, type GitOptions } from "./process.ts";
import { preparedHeadUpdate, preparedBranchDelete, type HeadUpdate } from "./ref-transaction.ts";
export { smallFile } from "./files.ts";

const execute = promisify(execFile);
const absent = (error: unknown): boolean => error instanceof Error && "code" in error && error.code === "ENOENT";
const contained = (root: string, file: string): boolean => { const relative = path.relative(root, file); return relative === "" || (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative)); };
export function identity(value: string): string {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(value) || value.includes("..") || value.endsWith(".") || value.endsWith(".lock")) throw new WorktreeError("invalid_input", "The task or spec identity is invalid.");
  return value;
}

/** Only this host builds Git arguments. Repository configuration never supplies executable helpers. */
export class WorktreeGit {
  readonly gitDir: string;
  readonly workspace: string;
  readonly #allowed: (file: string) => boolean | Promise<boolean>;
  readonly #privateDirectory: string | undefined;
  readonly #acl: WindowsDirectoryAcl | undefined;
  readonly #validatedConfiguration = new Set<string>();
  constructor(workspace: string, allowed: (file: string) => boolean | Promise<boolean>, privateDirectory?: string, acl?: WindowsDirectoryAcl) { this.workspace = workspace; this.#allowed = allowed; this.#privateDirectory = privateDirectory; this.#acl = acl; this.gitDir = path.join(workspace, ".git"); }

  async #metadata(file: string, optional = false) {
    const stat = await lstat(file).catch((error: unknown) => { if (optional && absent(error)) return null; throw error; });
    if (stat === null) return null;
    if ((!stat.isDirectory() && !stat.isFile()) || stat.isSymbolicLink() || await realpath(file) !== file || !(await this.#allowed(file))) throw new WorktreeError("unsafe", "Git metadata is linked, excluded, or outside the admitted repository.");
    return stat;
  }

  async admit(): Promise<void> {
    const marker = await this.#metadata(this.gitDir, true);
    if (!marker?.isDirectory()) throw new WorktreeError("unavailable", "Open a normal repository root with its own .git directory to manage worktrees.");
    if (await this.#metadata(path.join(this.gitDir, "commondir"), true)) throw new WorktreeError("unsafe", "The original repository uses an external common Git directory.");
    const entries: { file: string; name: string; directory: boolean }[] = [];
    const list = async (directory: string): Promise<void> => {
      const children = await readdir(directory, { withFileTypes: true });
      if (entries.length + children.length > 20_000) throw new WorktreeError("unsafe", "Git metadata exceeds the worktree inspection limit.");
      for (const child of children) entries.push({ file: path.join(directory, child.name), name: child.name, directory: child.isDirectory() });
    };
    await list(this.gitDir);
    // Check independent entries together. Open each directory only after its own fresh admission.
    const batchSize = 8;
    for (let start = 0; start < entries.length;) {
      const batch = entries.slice(start, start + batchSize);
      start += batch.length;
      const checked = await Promise.allSettled(batch.map(async ({ file, name, directory }) => {
        const stat = await this.#metadata(file);
        if (directory) {
          if (!stat?.isDirectory()) throw new WorktreeError("unsafe", "Git metadata changed during inspection.");
          await list(file);
        } else {
          if (!stat?.isFile()) throw new WorktreeError("unsafe", "Git metadata changed during inspection.");
          if (["alternates", "http-alternates"].includes(name) && stat.size) throw new WorktreeError("unsafe", "External Git object stores are unsupported.");
        }
      }));
      for (const result of checked) if (result.status === "rejected") throw result.reason;
    }
    for (const name of ["config", "config.worktree"]) {
      const file = path.join(this.gitDir, name);
      if (await this.#metadata(file, true)) await this.#configuration(await smallFile(file));
    }
  }

  #configText(text: string): void {
    if (text.includes("\0") || /^\s*\[\s*(?:include|includeif|filter)(?:\s|[.\]"\\])/im.test(text)) throw new WorktreeError("unsafe", "Git configuration includes or filters must be removed before worktree operations.");
  }

  async #configuration(text: string): Promise<void> {
    this.#configText(text);
    // Reuse only a pure parse of identical admitted bytes, never path/policy admission.
    const hash = createHash("sha256").update(text).digest("hex");
    if (this.#validatedConfiguration.has(hash)) return;
    const env = gitInvocation(this.workspace, this.gitDir, path.join(this.gitDir, "objects"), []).env;
    const stdout = await new Promise<string>((resolve, reject) => {
      const child = execFile("git", ["config", "--no-includes", "--file", "-", "--null", "--list"], { cwd: path.parse(this.workspace).root, encoding: "utf8", maxBuffer: GIT_OUTPUT_LIMIT, timeout: 30_000, windowsHide: true, env }, (error, output) => {
        if (error) reject(new WorktreeError("unsafe", "The admitted Git configuration could not be parsed safely.")); else resolve(output);
      });
      child.stdin?.on("error", () => {});
      child.stdin?.end(text);
    });
    for (const entry of stdout.split("\0")) {
      if (!entry) continue;
      const separator = entry.indexOf("\n"), key = (separator < 0 ? entry : entry.slice(0, separator)).toLowerCase();
      const value = separator < 0 ? "" : entry.slice(separator + 1);
      if (key.startsWith("include.") || key.startsWith("includeif.") || key.startsWith("filter.") || /^merge\..*\.driver$/.test(key) || (["core.bare", "core.sparsecheckout"].includes(key) && /^(true|on|yes|1)$/i.test(value)) || /^remote\..*\.promisor$/.test(key)) throw new WorktreeError("unsafe", "Git configuration uses unsupported includes, filters, merge helpers, or repository storage.");
    }
    this.#validatedConfiguration.add(hash);
    while (this.#validatedConfiguration.size > 8) this.#validatedConfiguration.delete(this.#validatedConfiguration.values().next().value!);
  }

  async owned(record: WorktreeRecord): Promise<string> {
    if (!record.root) throw new WorktreeError("unsafe", "The managed worktree directory is missing or linked.");
    if (this.#acl) await this.#acl.verify([record.root]);
    else if (await realpath(record.root) !== record.root || !(await lstat(record.root)).isDirectory()) throw new WorktreeError("unsafe", "The managed worktree directory is missing or linked.");
    identity(record.spec); identity(record.task);
    if (record.branch !== `mermaide/${record.spec}/${record.task}`) throw new WorktreeError("unsafe", "The managed branch identity changed.");
    const marker = path.join(record.root, ".git"), pointer = /^gitdir: ([^\r\n\0]+)\r?\n?$/.exec(await smallFile(marker, 4096));
    if (!pointer) throw new WorktreeError("unsafe", "The managed Git pointer is invalid.");
    const metadata = path.resolve(record.root, pointer[1]!);
    if (path.dirname(metadata) !== path.join(this.gitDir, "worktrees") || !(await this.#metadata(metadata))?.isDirectory()) throw new WorktreeError("unsafe", "The managed worktree points to unowned Git metadata.");
    const common = path.resolve(metadata, (await smallFile(path.join(metadata, "commondir"), 4096)).trim());
    const reciprocal = path.resolve(metadata, (await smallFile(path.join(metadata, "gitdir"), 4096)).trim());
    if (common !== this.gitDir || reciprocal !== marker || (await smallFile(path.join(metadata, "HEAD"), 4096)).trim() !== `ref: refs/heads/${record.branch}`) throw new WorktreeError("conflict", "The managed worktree ownership or checked-out branch changed.");
    const config = path.join(metadata, "config.worktree");
    if (await this.#metadata(config, true)) await this.#configuration(await smallFile(config));
    await this.directBranch(record.branch, metadata, record.root);
    return metadata;
  }

  async directBranch(branch: string, gitDir = this.gitDir, workspace = this.workspace): Promise<void> {
    const ref = `refs/heads/${branch}`, file = path.join(this.gitDir, ref);
    if (!contained(path.join(this.gitDir, "refs", "heads"), file)) throw new WorktreeError("unsafe", "The branch reference is outside the owned repository.");
    if (await this.#metadata(file, true)) {
      if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test((await smallFile(file, 4096)).trim())) throw new WorktreeError("unsafe", "Only direct branch references are supported; symbolic task or destination branches are not owned.");
      return;
    }
    // Packed/reftable refs have no loose file; inspect their kind through Git's ref backend.
    const symbolic = await this.#raw(workspace, ["symbolic-ref", "--quiet", "--no-recurse", ref], { expectedCodes: [1] }, gitDir);
    if (symbolic.code === 0 || (await this.#raw(workspace, ["show-ref", "--verify", "--quiet", ref], { expectedCodes: [1] }, gitDir)).code !== 0) throw new WorktreeError("unsafe", "The owned branch must exist as a direct reference, not a symbolic branch.");
  }

  async run(args: readonly string[], record?: WorktreeRecord, options: GitOptions = {}): Promise<{ readonly stdout: string; readonly code: number }> {
    await this.admit();
    const metadata = record ? await this.owned(record) : this.gitDir;
    return this.#raw(record?.root ?? this.workspace, args, options, metadata);
  }

  async #raw(cwd: string, args: readonly string[], options: GitOptions = {}, gitDir = this.gitDir): Promise<{ readonly stdout: string; readonly code: number }> {
    for (const [file, isDirectory] of [[options.indexFile, false], [options.objectDirectory, true]] as const) if (file) {
      if (!this.#privateDirectory || !path.isAbsolute(file) || !contained(this.#privateDirectory, file) || await realpath(isDirectory ? file : path.dirname(file)) !== (isDirectory ? file : path.dirname(file))) throw new WorktreeError("unsafe", "The Git scratch path is outside the owned data directory.");
      const stat = await lstat(file).catch((error: unknown) => { if (!isDirectory && absent(error)) return null; throw error; });
      if (stat && (stat.isSymbolicLink() || (isDirectory ? !stat.isDirectory() : !stat.isFile()))) throw new WorktreeError("unsafe", "The Git scratch path is linked or unsupported.");
    }
    const invocation = gitInvocation(cwd, gitDir, path.join(this.gitDir, "objects"), args, options);
    try {
      const result = await execute("git", invocation.args, { encoding: "utf8", maxBuffer: options.maxBuffer ?? GIT_OUTPUT_LIMIT, timeout: 30_000, windowsHide: true, env: invocation.env });
      return { stdout: result.stdout, code: 0 };
    } catch (error: unknown) {
      if (error instanceof Error && "code" in error && typeof error.code === "number" && options.expectedCodes?.includes(error.code) && "stdout" in error && typeof error.stdout === "string") return { stdout: error.stdout, code: error.code };
      throw new WorktreeError("unavailable", `The local Git ${args[0] ?? "operation"} operation failed. No external helper output is exposed.`);
    }
  }

  async head(record?: WorktreeRecord): Promise<string> {
    const { stdout } = await this.run(["rev-parse", "--verify", "HEAD^{commit}"], record);
    const sha = stdout.trim(); if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(sha)) throw new WorktreeError("unsafe", "The repository has no valid committed base.");
    return sha;
  }

  async branchExists(branch: string): Promise<boolean> {
    if ((await this.run(["symbolic-ref", "--quiet", "--no-recurse", `refs/heads/${branch}`], undefined, { expectedCodes: [1] })).code === 0) return true;
    return (await this.run(["show-ref", "--verify", "--quiet", `refs/heads/${branch}`], undefined, { expectedCodes: [1] })).code === 0;
  }

  async metadata(record?: WorktreeRecord): Promise<string> { await this.admit(); return record ? this.owned(record) : this.gitDir; }

  async withHeadUpdate(input: HeadUpdate, operation: () => Promise<void>, rollback?: () => Promise<void>, record?: WorktreeRecord): Promise<void> {
    const gitDir = await this.metadata(record);
    await preparedHeadUpdate({ ...input, workspace: record?.root ?? this.workspace, gitDir, originalObjects: path.join(this.gitDir, "objects") }, operation, rollback);
  }

  async deleteBranch(branch: string, oldHead: string): Promise<void> {
    await this.admit();
    await preparedBranchDelete({ workspace: this.workspace, gitDir: this.gitDir, originalObjects: path.join(this.gitDir, "objects"), expectedBranch: branch, oldHead });
  }
}

export { contained };
