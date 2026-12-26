// Copyright (c) 2025 opencode
// SPDX-License-Identifier: MIT
// Ported from: sst/opencode@b471c2b4495747353af768fbf2e0790c9d820ce2 packages/opencode/test/snapshot/snapshot.test.ts
//
// Modified by the Mermaide contributors: the same cases on vitest against Mermaide's Snapshot,
// with the shadow repository in a separate temp data directory. Cases about opencode's project
// subdirectories and secondary git worktrees are left out (a Mermaide Core snapshots its whole
// workspace). Added: workspaces that aren't git repositories, the user's `.git` staying untouched,
// a failed snapshot throwing, paths outside the workspace, `show`, and `diffPaths`.
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, statSync } from "node:fs";
import fs from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Snapshot, SnapshotError, type Patch } from "../src/index.ts";

// Git always outputs /-separated paths internally. Snapshot.patch() joins them with path.join
// then normalizes back to /. This helper does the same for expected values.
const fwd = (...parts: string[]) => path.join(...parts).replaceAll("\\", "/");
const SNAPSHOT_BATCH_BOUNDARY = 100;
const OVER_BATCH_COUNT = SNAPSHOT_BATCH_BOUNDARY + 1;
const MIXED_BATCH_GROUP_COUNT = Math.ceil(OVER_BATCH_COUNT / 4);

const cleanups: string[] = [];
afterEach(async () => {
  // Windows holds a folder a moment after the git that used it exits.
  for (const dir of cleanups.splice(0)) await fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.email=test@example.com", "-c", "user.name=Test", "-c", "commit.gpgsign=false", "-c", "maintenance.auto=false", ...args], { cwd, stdio: "pipe" });

const write = async (file: string, content: string | Uint8Array) => {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, content);
};
const readText = (file: string) => fs.readFile(file, "utf8");
const exists = (file: string) => fs.lstat(file).then(() => true, () => false);
const rm = (file: string) => fs.rm(file, { recursive: true, force: true });

interface Fixture {
  readonly path: string;
  readonly data: string;
  readonly snapshot: Snapshot;
  readonly extra: { readonly aContent: string; readonly bContent: string };
}

/** A workspace with a.txt and b.txt (a git repository with a first commit unless `git: false`) and a separate data dir. */
async function bootstrap(options: { readonly git?: boolean; readonly files?: boolean } = {}): Promise<Fixture> {
  const root = await fs.mkdtemp(path.join(tmpdir(), "mermaide-snap-"));
  cleanups.push(root);
  const dir = await fs.realpath(path.join(root));
  const workspace = path.join(dir, "ws");
  const data = path.join(dir, "data");
  await fs.mkdir(workspace);
  if (options.git !== false) {
    git(workspace, "init", "--quiet");
    git(workspace, "commit", "--allow-empty", "--quiet", "-m", "root");
  }
  const unique = Math.random().toString(36).slice(2);
  const extra = { aContent: `A${unique}`, bContent: `B${unique}` };
  if (options.files !== false) {
    await write(`${workspace}/a.txt`, extra.aContent);
    await write(`${workspace}/b.txt`, extra.bContent);
  }
  return { path: workspace, data, extra, snapshot: new Snapshot({ worktree: workspace, gitdir: path.join(data, "snapshot", "ws") }) };
}

async function tracked(options?: { readonly git?: boolean }): Promise<Fixture & { readonly before: string }> {
  const tmp = await bootstrap(options);
  const before = await tmp.snapshot.track();
  expect(before).toBeTruthy();
  return { ...tmp, before };
}

describe("Snapshot (ported from opencode)", () => {
  it("tracks deleted files correctly", async () => {
    const { path: dir, snapshot, before } = await tracked();
    await rm(`${dir}/a.txt`);
    expect((await snapshot.patch(before)).files).toContain(fwd(dir, "a.txt"));
  });

  it("revert should remove new files", async () => {
    const { path: dir, snapshot, before } = await tracked();
    await write(`${dir}/new.txt`, "NEW");
    const patch = await snapshot.patch(before);
    await snapshot.revert([patch]);
    expect(await exists(`${dir}/new.txt`)).toBe(false);
  });

  it("revert in subdirectory", async () => {
    const { path: dir, snapshot, before } = await tracked();
    await write(`${dir}/sub/file.txt`, "SUB");
    await snapshot.revert([await snapshot.patch(before)]);
    expect(await exists(`${dir}/sub/file.txt`)).toBe(false);
  });

  it("multiple file operations", async () => {
    const { path: dir, snapshot, before, extra } = await tracked();
    await rm(`${dir}/a.txt`);
    await write(`${dir}/c.txt`, "C");
    await write(`${dir}/dir/d.txt`, "D");
    await write(`${dir}/b.txt`, "MODIFIED");
    await snapshot.revert([await snapshot.patch(before)]);
    expect(await readText(`${dir}/a.txt`)).toBe(extra.aContent);
    expect(await exists(`${dir}/c.txt`)).toBe(false);
    expect(await readText(`${dir}/b.txt`)).toBe(extra.bContent);
  });

  it("empty directory handling", async () => {
    const { path: dir, snapshot, before } = await tracked();
    await fs.mkdir(`${dir}/empty`);
    expect((await snapshot.patch(before)).files.length).toBe(0);
  });

  it("binary file handling", async () => {
    const { path: dir, snapshot, before } = await tracked();
    await write(`${dir}/image.png`, new Uint8Array([0x89, 0x50, 0x4e, 0x47]));
    const patch = await snapshot.patch(before);
    expect(patch.files).toContain(fwd(dir, "image.png"));
    await snapshot.revert([patch]);
    expect(await exists(`${dir}/image.png`)).toBe(false);
  });

  it("symlink handling", async () => {
    const { path: dir, snapshot, before } = await tracked();
    await fs.symlink(`${dir}/a.txt`, `${dir}/link.txt`, "file");
    expect((await snapshot.patch(before)).files).toContain(fwd(dir, "link.txt"));
  });

  it("file under size limit handling", async () => {
    const { path: dir, snapshot, before } = await tracked();
    await write(`${dir}/large.txt`, "x".repeat(1024 * 1024));
    expect((await snapshot.patch(before)).files).toContain(fwd(dir, "large.txt"));
  });

  it("large added files are skipped", async () => {
    const { path: dir, snapshot, before } = await tracked();
    await write(`${dir}/huge.txt`, new Uint8Array(2 * 1024 * 1024 + 1));
    expect((await snapshot.patch(before)).files).toEqual([]);
    expect(await snapshot.diff(before)).toBe("");
    expect(await snapshot.track()).toBe(before);
  });

  it("nested directory revert", async () => {
    const { path: dir, snapshot, before } = await tracked();
    await write(`${dir}/level1/level2/level3/deep.txt`, "DEEP");
    await snapshot.revert([await snapshot.patch(before)]);
    expect(await exists(`${dir}/level1/level2/level3/deep.txt`)).toBe(false);
  });

  it("special characters in filenames", async () => {
    const { path: dir, snapshot, before } = await tracked();
    await write(`${dir}/file with spaces.txt`, "SPACES");
    await write(`${dir}/file-with-dashes.txt`, "DASHES");
    await write(`${dir}/file_with_underscores.txt`, "UNDERSCORES");
    const files = (await snapshot.patch(before)).files;
    expect(files).toContain(fwd(dir, "file with spaces.txt"));
    expect(files).toContain(fwd(dir, "file-with-dashes.txt"));
    expect(files).toContain(fwd(dir, "file_with_underscores.txt"));
  });

  it("revert with empty patches", async () => {
    const { snapshot } = await bootstrap();
    await snapshot.revert([]);
    await snapshot.revert([{ hash: "dummy", files: [] }]);
  });

  it("distinguishes an unchanged shell workspace from a missing baseline", async () => {
    const { snapshot } = await bootstrap({ git: false });
    const hash = await snapshot.track({ strict: true });
    await expect(snapshot.changedPaths(hash)).resolves.toEqual([]);
    await expect(snapshot.changedPaths("0".repeat(hash.length))).rejects.toThrow(SnapshotError);
  });

  it("compares both rename paths and new files without staging shell output", async () => {
    const { snapshot, path: dir } = await bootstrap({ git: false });
    await write(path.join(dir, ".gitignore"), "ignored.txt\n");
    const hash = await snapshot.track({ strict: true });
    await fs.rename(path.join(dir, "a.txt"), path.join(dir, "moved file.txt"));
    await write(path.join(dir, "new.txt"), "new");
    await write(path.join(dir, "ignored.txt"), "ignored");
    const files = ["a.txt", "moved file.txt", "new.txt"];
    expect(await snapshot.changedPaths(hash)).toEqual(files);
    expect(git(dir, "--git-dir", snapshot.gitdir, "--work-tree", dir, "write-tree").toString().trim()).toBe(hash);
    expect(await snapshot.changedPaths(hash)).toEqual(files);
  });

  it("patch with invalid hash", async () => {
    const { path: dir, snapshot } = await tracked();
    await write(`${dir}/test.txt`, "TEST");
    const patch = await snapshot.patch("invalid-hash-12345");
    expect(patch.files).toEqual([]);
    expect(patch.hash).toBe("invalid-hash-12345");
  });

  it("revert non-existent file", async () => {
    const { path: dir, snapshot, before } = await tracked();
    await snapshot.revert([{ hash: before, files: [`${dir}/nonexistent.txt`] }]);
    expect(await exists(`${dir}/nonexistent.txt`)).toBe(false);
  });

  it("unicode filenames", async () => {
    const { path: dir, snapshot, before } = await tracked();
    const unicodeFiles = [
      { path: fwd(dir, "文件.txt"), content: "chinese content" },
      { path: fwd(dir, "🚀rocket.txt"), content: "emoji content" },
      { path: fwd(dir, "café.txt"), content: "accented content" },
      { path: fwd(dir, "файл.txt"), content: "cyrillic content" },
    ];
    await Promise.all(unicodeFiles.map((file) => write(file.path, file.content)));
    const patch = await snapshot.patch(before);
    expect(patch.files.length).toBe(4);
    for (const file of unicodeFiles) expect(patch.files).toContain(file.path);
    await snapshot.revert([patch]);
    for (const file of unicodeFiles) expect(await exists(file.path)).toBe(false);
  });

  it("unicode filenames in subdirectories", async () => {
    const { path: dir, snapshot, before } = await tracked();
    const deepFile = fwd(dir, "目录", "подкаталог", "文件.txt");
    await write(deepFile, "deep unicode content");
    const patch = await snapshot.patch(before);
    expect(patch.files).toContain(deepFile);
    await snapshot.revert([patch]);
    expect(await exists(deepFile)).toBe(false);
  });

  it("very long filenames", async () => {
    const { path: dir, snapshot, before } = await tracked();
    const longFile = fwd(dir, `${"a".repeat(200)}.txt`);
    await write(longFile, "long filename content");
    const patch = await snapshot.patch(before);
    expect(patch.files).toContain(longFile);
    await snapshot.revert([patch]);
    expect(await exists(longFile)).toBe(false);
  });

  it("hidden files", async () => {
    const { path: dir, snapshot, before } = await tracked();
    await write(`${dir}/.hidden`, "hidden content");
    await write(`${dir}/.gitignore`, "*.log");
    await write(`${dir}/.config`, "config content");
    const patch = await snapshot.patch(before);
    expect(patch.files).toContain(fwd(dir, ".hidden"));
    expect(patch.files).toContain(fwd(dir, ".gitignore"));
    expect(patch.files).toContain(fwd(dir, ".config"));
  });

  it("nested symlinks", async () => {
    const { path: dir, snapshot, before } = await tracked();
    await write(`${dir}/sub/dir/target.txt`, "target content");
    await fs.symlink(`${dir}/sub/dir/target.txt`, `${dir}/sub/dir/link.txt`, "file");
    await fs.symlink(`${dir}/sub`, `${dir}/sub-link`, "dir");
    const patch = await snapshot.patch(before);
    expect(patch.files).toContain(fwd(dir, "sub", "dir", "link.txt"));
    expect(patch.files).toContain(fwd(dir, "sub-link"));
  });

  it("file permissions and ownership changes", async () => {
    const { path: dir, snapshot, before } = await tracked();
    await fs.chmod(`${dir}/a.txt`, 0o600);
    await fs.chmod(`${dir}/a.txt`, 0o755);
    await fs.chmod(`${dir}/a.txt`, 0o644);
    expect((await snapshot.patch(before)).files.length).toBe(0);
  });

  it("circular symlinks", async () => {
    const { path: dir, snapshot, before } = await tracked();
    await fs.symlink(`${dir}/circular`, `${dir}/circular`, "dir").catch(() => undefined);
    expect((await snapshot.patch(before)).files.length).toBeGreaterThanOrEqual(0);
  });

  it("source project gitignore is respected - ignored files are not snapshotted", async () => {
    const tmp = await bootstrap({ files: false });
    const dir = tmp.path;
    await write(`${dir}/.gitignore`, "*.ignored\nbuild/\nnode_modules/\n");
    await write(`${dir}/tracked.txt`, "tracked content");
    await write(`${dir}/ignored.ignored`, "ignored content");
    await write(`${dir}/build/output.js`, "build output");
    await write(`${dir}/normal.js`, "normal js");
    git(dir, "add", ".");
    git(dir, "commit", "--quiet", "-m", "init");
    const before = await tmp.snapshot.track();
    await write(`${dir}/tracked.txt`, "modified tracked");
    await write(`${dir}/new.ignored`, "new ignored");
    await write(`${dir}/new-tracked.txt`, "new tracked");
    await write(`${dir}/build/new-build.js`, "new build file");
    const patch = await tmp.snapshot.patch(before);
    expect(patch.files).toContain(fwd(dir, "new-tracked.txt"));
    expect(patch.files).toContain(fwd(dir, "tracked.txt"));
    expect(patch.files).not.toContain(fwd(dir, "new.ignored"));
    expect(patch.files).not.toContain(fwd(dir, "ignored.ignored"));
    expect(patch.files).not.toContain(fwd(dir, "build/output.js"));
    expect(patch.files).not.toContain(fwd(dir, "build/new-build.js"));
  });

  it("gitignore changes", async () => {
    const { path: dir, snapshot, before } = await tracked();
    await write(`${dir}/.gitignore`, "*.ignored");
    await write(`${dir}/test.ignored`, "ignored content");
    await write(`${dir}/normal.txt`, "normal content");
    const patch = await snapshot.patch(before);
    expect(patch.files).toContain(fwd(dir, ".gitignore"));
    expect(patch.files).toContain(fwd(dir, "normal.txt"));
    expect(patch.files).not.toContain(fwd(dir, "test.ignored"));
  });

  it("files tracked in snapshot but now gitignored are filtered out", async () => {
    const { path: dir, snapshot } = await bootstrap();
    await write(`${dir}/later-ignored.txt`, "initial content");
    const before = await snapshot.track();
    await write(`${dir}/later-ignored.txt`, "modified content");
    await write(`${dir}/.gitignore`, "later-ignored.txt\n");
    await write(`${dir}/still-tracked.txt`, "new tracked file");
    const patch = await snapshot.patch(before);
    expect(patch.files).not.toContain(fwd(dir, "later-ignored.txt"));
    expect(patch.files).toContain(fwd(dir, ".gitignore"));
    expect(patch.files).toContain(fwd(dir, "still-tracked.txt"));
  });

  it("gitignore updated between track calls filters from diff", async () => {
    const { path: dir, snapshot, before } = await tracked();
    await write(`${dir}/a.txt`, "modified content");
    await write(`${dir}/.gitignore`, "a.txt\n");
    await write(`${dir}/b.txt`, "also modified");
    const after = await snapshot.track();
    const diffs = await snapshot.diffFull(before, after);
    expect(diffs.some((x) => x.file === "a.txt")).toBe(false);
    expect(diffs.some((x) => x.file === ".gitignore")).toBe(true);
    expect(diffs.some((x) => x.file === "b.txt")).toBe(true);
  });

  it("git info exclude changes", async () => {
    const { path: dir, snapshot, before } = await tracked();
    const file = `${dir}/.git/info/exclude`;
    await write(file, `${(await readText(file).catch(() => "")).trimEnd()}\nignored.txt\n`);
    await write(`${dir}/ignored.txt`, "ignored content");
    await write(`${dir}/normal.txt`, "normal content");
    const patch = await snapshot.patch(before);
    expect(patch.files).toContain(fwd(dir, "normal.txt"));
    expect(patch.files).not.toContain(fwd(dir, "ignored.txt"));
    const after = await snapshot.track();
    const diffs = await snapshot.diffFull(before, after);
    expect(diffs.some((x) => x.file === "normal.txt")).toBe(true);
    expect(diffs.some((x) => x.file === "ignored.txt")).toBe(false);
  });

  it("git info exclude keeps global excludes", async () => {
    const tmp = await bootstrap();
    const dir = tmp.path;
    const global = `${tmp.data}-global.ignore`;
    const config = `${tmp.data}-global.gitconfig`;
    await write(global, "global.tmp\n");
    await write(config, `[core]\n\texcludesFile = ${global.replaceAll("\\", "/")}\n`);
    const previous = process.env.GIT_CONFIG_GLOBAL;
    process.env.GIT_CONFIG_GLOBAL = config;
    try {
      const before = await tmp.snapshot.track();
      const file = `${dir}/.git/info/exclude`;
      await write(file, `${(await readText(file).catch(() => "")).trimEnd()}\ninfo.tmp\n`);
      await write(`${dir}/global.tmp`, "global content");
      await write(`${dir}/info.tmp`, "info content");
      await write(`${dir}/normal.txt`, "normal content");
      const patch = await tmp.snapshot.patch(before);
      expect(patch.files).toContain(fwd(dir, "normal.txt"));
      expect(patch.files).not.toContain(fwd(dir, "global.tmp"));
      expect(patch.files).not.toContain(fwd(dir, "info.tmp"));
    } finally {
      if (previous) process.env.GIT_CONFIG_GLOBAL = previous;
      else delete process.env.GIT_CONFIG_GLOBAL;
    }
  });

  it("concurrent file operations during patch", async () => {
    const { path: dir, snapshot, before } = await tracked();
    const writer = (async () => {
      for (let i = 0; i < 10; i++) {
        await write(`${dir}/concurrent${i}.txt`, `concurrent${i}`);
        await new Promise((resolve) => setTimeout(resolve, 1));
      }
    })();
    const patch = await snapshot.patch(before);
    await writer;
    expect(patch.files.length).toBeGreaterThanOrEqual(0);
  });

  it("snapshot state isolation between projects", async () => {
    const tmp1 = await bootstrap();
    const tmp2 = await bootstrap();
    const before1 = await tmp1.snapshot.track();
    await write(`${tmp1.path}/project1.txt`, "project1 content");
    expect((await tmp1.snapshot.patch(before1)).files).toContain(fwd(tmp1.path, "project1.txt"));
    const before2 = await tmp2.snapshot.track();
    await write(`${tmp2.path}/project2.txt`, "project2 content");
    const patch2 = await tmp2.snapshot.patch(before2);
    expect(patch2.files).toContain(fwd(tmp2.path, "project2.txt"));
    expect(patch2.files).not.toContain(fwd(tmp1.path, "project1.txt"));
    // Two repositories' worth of git runs: over 5 s on the Windows runner.
  }, 30_000);

  it("track with no changes returns same hash", async () => {
    const { snapshot, before } = await tracked();
    expect(await snapshot.track()).toBe(before);
    expect(await snapshot.track()).toBe(before);
  });

  it("diff function with various changes", async () => {
    const { path: dir, snapshot, before } = await tracked();
    await rm(`${dir}/a.txt`);
    await write(`${dir}/new.txt`, "new content");
    await write(`${dir}/b.txt`, "modified content");
    const diff = await snapshot.diff(before);
    expect(diff).toContain("a.txt");
    expect(diff).toContain("b.txt");
    expect(diff).toContain("new.txt");
  });

  it("restore function", async () => {
    const { path: dir, snapshot, before, extra } = await tracked();
    await rm(`${dir}/a.txt`);
    await write(`${dir}/new.txt`, "new content");
    await write(`${dir}/b.txt`, "modified");
    await snapshot.restore(before);
    expect(await exists(`${dir}/a.txt`)).toBe(true);
    expect(await readText(`${dir}/a.txt`)).toBe(extra.aContent);
    expect(await exists(`${dir}/new.txt`)).toBe(true);
    expect(await readText(`${dir}/b.txt`)).toBe(extra.bContent);
  });

  it("revert should not delete files that existed but were deleted in snapshot", async () => {
    const { path: dir, snapshot } = await bootstrap();
    expect(await snapshot.track()).toBeTruthy();
    await rm(`${dir}/a.txt`);
    const snapshot2 = await snapshot.track();
    await write(`${dir}/a.txt`, "recreated content");
    const patch = await snapshot.patch(snapshot2);
    expect(patch.files).toContain(fwd(dir, "a.txt"));
    await snapshot.revert([patch]);
    expect(await exists(`${dir}/a.txt`)).toBe(false);
  });

  it("revert preserves file that existed in snapshot when deleted then recreated", async () => {
    const { path: dir, snapshot } = await bootstrap();
    await write(`${dir}/existing.txt`, "original content");
    const hash = await snapshot.track();
    await rm(`${dir}/existing.txt`);
    await write(`${dir}/existing.txt`, "recreated");
    await write(`${dir}/newfile.txt`, "new");
    const patch = await snapshot.patch(hash);
    expect(patch.files).toContain(fwd(dir, "existing.txt"));
    expect(patch.files).toContain(fwd(dir, "newfile.txt"));
    await snapshot.revert([patch]);
    expect(await exists(`${dir}/newfile.txt`)).toBe(false);
    expect(await readText(`${dir}/existing.txt`)).toBe("original content");
  });

  it("diffFull sets status based on git change type", async () => {
    const { path: dir, snapshot } = await bootstrap();
    await write(`${dir}/grow.txt`, "one\n");
    await write(`${dir}/trim.txt`, "line1\nline2\n");
    await write(`${dir}/delete.txt`, "gone");
    const before = await snapshot.track();
    await write(`${dir}/grow.txt`, "one\ntwo\n");
    await write(`${dir}/trim.txt`, "line1\n");
    await rm(`${dir}/delete.txt`);
    await write(`${dir}/added.txt`, "new");
    const after = await snapshot.track();
    const diffs = await snapshot.diffFull(before, after);
    expect(diffs.length).toBe(4);
    expect(diffs.find((d) => d.file === "added.txt")?.status).toBe("added");
    expect(diffs.find((d) => d.file === "delete.txt")?.status).toBe("deleted");
    const grow = diffs.find((d) => d.file === "grow.txt");
    expect(grow).toMatchObject({ status: "modified", deletions: 0 });
    expect(grow?.additions).toBeGreaterThan(0);
    const trim = diffs.find((d) => d.file === "trim.txt");
    expect(trim).toMatchObject({ status: "modified", additions: 0 });
    expect(trim?.deletions).toBeGreaterThan(0);
  });

  it("diffFull with a large interleaved mixed diff", async () => {
    const { path: dir, snapshot } = await bootstrap();
    const ids = Array.from({ length: MIXED_BATCH_GROUP_COUNT }, (_, i) => i.toString().padStart(3, "0"));
    const mod = ids.map((id) => fwd(dir, "mix", `${id}-mod.txt`));
    const del = ids.map((id) => fwd(dir, "mix", `${id}-del.txt`));
    const add = ids.map((id) => fwd(dir, "mix", `${id}-add.txt`));
    const bin = ids.map((id) => fwd(dir, "mix", `${id}-bin.bin`));
    await Promise.all([...mod.map((file, i) => write(file, `before-${ids[i]}-é\n🙂\nline`)), ...del.map((file, i) => write(file, `gone-${ids[i]}\n你好`)), ...bin.map((file, i) => write(file, new Uint8Array([0, i, 255, i % 251])))]);
    const before = await snapshot.track();
    await Promise.all([...mod.map((file, i) => write(file, `after-${ids[i]}-é\n🚀\nline`)), ...add.map((file, i) => write(file, `new-${ids[i]}\nこんにちは`)), ...bin.map((file, i) => write(file, new Uint8Array([9, i, 8, i % 251]))), ...del.map((file) => rm(file))]);
    const after = await snapshot.track();
    const diffs = await snapshot.diffFull(before, after);
    expect(diffs).toHaveLength(ids.length * 4);
    const map = new Map(diffs.map((item) => [item.file, item]));
    for (const id of ids) {
      const m = map.get(`mix/${id}-mod.txt`);
      expect(m?.patch).toContain(`-before-${id}-é`);
      expect(m?.patch).toContain(`+after-${id}-é`);
      expect(m?.status).toBe("modified");
      const d = map.get(`mix/${id}-del.txt`);
      expect(d?.patch).toContain(`-gone-${id}`);
      expect(d?.status).toBe("deleted");
      const a = map.get(`mix/${id}-add.txt`);
      expect(a?.patch).toContain(`+new-${id}`);
      expect(a?.status).toBe("added");
      expect(map.get(`mix/${id}-bin.bin`)).toMatchObject({ patch: "", additions: 0, deletions: 0, status: "modified" });
    }
  }, 30_000);

  it("diffFull preserves git diff order across batch boundaries", async () => {
    const { path: dir, snapshot } = await bootstrap();
    const ids = Array.from({ length: OVER_BATCH_COUNT }, (_, i) => i.toString().padStart(3, "0"));
    await Promise.all(ids.map((id) => write(`${dir}/order/${id}.txt`, `before-${id}`)));
    const before = await snapshot.track();
    await Promise.all(ids.map((id) => write(`${dir}/order/${id}.txt`, `after-${id}`)));
    const after = await snapshot.track();
    expect((await snapshot.diffFull(before, after)).map((item) => item.file)).toEqual(ids.map((id) => `order/${id}.txt`));
  }, 30_000);

  it("diffFull with file modifications, deletions, and additions", async () => {
    const { path: dir, snapshot, before, extra } = await tracked();
    await write(`${dir}/b.txt`, "modified content");
    await rm(`${dir}/a.txt`);
    await write(`${dir}/multi.txt`, "line1\nline2\nline3");
    const after = await snapshot.track();
    const diffs = await snapshot.diffFull(before, after);
    expect(diffs.length).toBe(3);
    const b = diffs.find((d) => d.file === "b.txt");
    expect(b?.patch).toContain(`-${extra.bContent}`);
    expect(b?.patch).toContain("+modified content");
    expect(diffs.find((d) => d.file === "a.txt")).toMatchObject({ additions: 0, deletions: 1 });
    expect(diffs.find((d) => d.file === "multi.txt")).toMatchObject({ additions: 3, deletions: 0 });
  });

  it("diffFull with no changes", async () => {
    const { snapshot, before } = await tracked();
    const after = await snapshot.track();
    expect((await snapshot.diffFull(before, after)).length).toBe(0);
  });

  it("diffFull with binary file changes", async () => {
    const { path: dir, snapshot, before } = await tracked();
    await write(`${dir}/binary.bin`, new Uint8Array([0x00, 0x01, 0x02, 0x03]));
    const after = await snapshot.track();
    const diffs = await snapshot.diffFull(before, after);
    expect(diffs.length).toBe(1);
    expect(diffs[0]).toMatchObject({ file: "binary.bin", patch: "" });
  });

  it("revert with overlapping files across patches uses first patch hash", async () => {
    const { path: dir, snapshot } = await bootstrap();
    await write(`${dir}/shared.txt`, "v1");
    const snap1 = await snapshot.track();
    await write(`${dir}/shared.txt`, "v2");
    const snap2 = await snapshot.track();
    await write(`${dir}/shared.txt`, "v3");
    const patch1 = await snapshot.patch(snap1);
    const patch2 = await snapshot.patch(snap2);
    expect(patch1.files).toContain(fwd(dir, "shared.txt"));
    expect(patch2.files).toContain(fwd(dir, "shared.txt"));
    await snapshot.revert([patch1, patch2]);
    expect(await readText(`${dir}/shared.txt`)).toBe("v1");
  });

  it("revert preserves patch order when the same hash appears again", async () => {
    const { path: dir, snapshot } = await bootstrap();
    await write(`${dir}/foo/bar`, "v1");
    await write(`${dir}/a.txt`, "v1");
    const snap1 = await snapshot.track();
    await rm(`${dir}/foo`);
    await write(`${dir}/foo`, "v2");
    await write(`${dir}/a.txt`, "v2");
    const snap2 = await snapshot.track();
    await rm(`${dir}/foo`);
    await write(`${dir}/a.txt`, "v3");
    await snapshot.revert([
      { hash: snap1, files: [fwd(dir, "a.txt")] },
      { hash: snap2, files: [fwd(dir, "foo")] },
      { hash: snap1, files: [fwd(dir, "foo", "bar")] },
    ]);
    expect(await readText(`${dir}/a.txt`)).toBe("v1");
    expect(statSync(`${dir}/foo`).isDirectory()).toBe(true);
    expect(await readText(`${dir}/foo/bar`)).toBe("v1");
  });

  it("revert handles large mixed batches across chunk boundaries", async () => {
    const { path: dir, snapshot } = await bootstrap();
    const base = Array.from({ length: OVER_BATCH_COUNT }, (_, i) => fwd(dir, "batch", `${i}.txt`));
    const fresh = [fwd(dir, "fresh", "0.txt")];
    await Promise.all(base.map((file, i) => write(file, `base-${i}`)));
    const snap = await snapshot.track();
    await Promise.all([...base.map((file, i) => write(file, `next-${i}`)), ...fresh.map((file, i) => write(file, `fresh-${i}`))]);
    const patch = await snapshot.patch(snap);
    expect(patch.files.length).toBe(base.length + fresh.length);
    await snapshot.revert([patch]);
    for (let i = 0; i < base.length; i++) expect(await readText(base[i] ?? "")).toBe(`base-${i}`);
    for (const file of fresh) expect(await exists(file)).toBe(false);
  }, 30_000);
});

describe("Snapshot (Mermaide)", () => {
  it("works in a workspace that isn't a git repository, and honours its .gitignore", async () => {
    const { path: dir, snapshot, before, extra } = await tracked({ git: false });
    expect(existsSync(`${dir}/.git`)).toBe(false);
    await write(`${dir}/.gitignore`, "*.log\n");
    await write(`${dir}/debug.log`, "noise");
    await write(`${dir}/a.txt`, "changed");
    const patch = await snapshot.patch(before);
    expect(patch.files).toContain(fwd(dir, "a.txt"));
    expect(patch.files).not.toContain(fwd(dir, "debug.log"));
    await snapshot.revert([patch]);
    expect(await readText(`${dir}/a.txt`)).toBe(extra.aContent);
    // The workspace still isn't a repository: nothing was written into it.
    expect(existsSync(`${dir}/.git`)).toBe(false);
  });

  it("never writes to the workspace's own .git", async () => {
    const tmp = await bootstrap();
    const listing = (dir: string): string[] => readdirSync(dir, { recursive: true, encoding: "utf8" }).sort();
    const stamp = (dir: string) => listing(dir).map((file) => `${file}:${statSync(path.join(dir, file)).mtimeMs}`);
    const gitDir = `${tmp.path}/.git`;
    const before = stamp(gitDir);
    const hash = await tmp.snapshot.track();
    await write(`${tmp.path}/a.txt`, "changed");
    await tmp.snapshot.show(hash, "a.txt");
    await tmp.snapshot.excluded(hash, ["a.txt"]);
    await tmp.snapshot.revert([await tmp.snapshot.patch(hash)]);
    expect(stamp(gitDir)).toEqual(before);
    expect(existsSync(tmp.snapshot.gitdir)).toBe(true);
    expect(tmp.snapshot.gitdir.startsWith(tmp.path)).toBe(false);
  });

  it("refuses a shadow repository inside the workspace", async () => {
    const tmp = await bootstrap();
    expect(() => new Snapshot({ worktree: tmp.path, gitdir: path.join(tmp.path, ".mermaide-snap") })).toThrow(/outside the workspace/);
  });

  it("throws a SnapshotError when git can't run", async () => {
    const tmp = await bootstrap();
    const broken = new Snapshot({ worktree: tmp.path, gitdir: path.join(tmp.data, "snap"), git: path.join(tmp.data, "no-such-git") });
    await expect(broken.track()).rejects.toBeInstanceOf(SnapshotError);
  });

  it("throws a SnapshotError for a corrupted snapshot repository", async () => {
    const tmp = await bootstrap();
    await tmp.snapshot.track();
    await fs.writeFile(path.join(tmp.snapshot.gitdir, "index"), "not an index");
    await write(`${tmp.path}/a.txt`, "changed");
    await expect(tmp.snapshot.track()).rejects.toBeInstanceOf(SnapshotError);
  });

  it("refuses to revert files outside the workspace", async () => {
    const tmp = await bootstrap();
    const hash = await tmp.snapshot.track();
    const outside = path.join(tmp.data, "..", "outside.txt");
    await write(outside, "keep me");
    const result = await tmp.snapshot.revert([{ hash, files: [outside, "../outside.txt"] } satisfies Patch]);
    expect(result.failed).toHaveLength(2);
    expect(await readText(outside)).toBe("keep me");
  });

  it("shows a file's content and mode in a snapshot, or null when it wasn't there", async () => {
    const { path: dir, snapshot, before, extra } = await tracked();
    await write(`${dir}/a.txt`, "changed");
    const shown = await snapshot.show(before, "a.txt");
    expect(shown?.data.toString("utf8")).toBe(extra.aContent);
    expect(shown?.mode).toBe("100644");
    expect(await snapshot.show(before, "missing.txt")).toBeNull();
    expect(await snapshot.show(before, "../escape.txt")).toBeNull();
  });

  it("tells which files a snapshot can't stand for: ignored ones and large new ones", async () => {
    const { path: dir, snapshot } = await bootstrap({ git: false });
    await write(`${dir}/.gitignore`, ".env\n");
    await write(`${dir}/.env`, "SECRET=1");
    const before = await snapshot.track();
    await write(`${dir}/huge.bin`, new Uint8Array(2 * 1024 * 1024 + 1));
    await write(`${dir}/new.txt`, "fine");
    expect([...(await snapshot.excluded(before, [".env", "huge.bin", "new.txt", "a.txt", "gone.txt"]))].sort()).toEqual([".env", "huge.bin"]);
  });
});
