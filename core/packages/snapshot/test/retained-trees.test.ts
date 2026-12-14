import { expect, it } from "vitest";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { Snapshot } from "../src/snapshot.ts";

it("keeps every still-restorable checkpoint tree through background garbage collection", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "mermaide-keep-tree-"))), workspace = join(root, "workspace"), gitdir = join(root, "snapshot"); mkdirSync(workspace);
  try {
    const retained: string[] = [];
    const snapshot = new Snapshot({ worktree: workspace, gitdir, retainedTrees: () => retained });
    writeFileSync(join(workspace, "note.txt"), "restorable earlier version"); const old = await snapshot.track(); retained.push(old);
    const before = spawnSync("git", ["--git-dir", gitdir, "show", `${old}:note.txt`], { encoding: "utf8" }); expect(before.status, before.stderr).toBe(0); expect(before.stdout).toBe("restorable earlier version");
    writeFileSync(join(workspace, "note.txt"), "latest version"); retained.push(await snapshot.track());
    const objects = spawnSync("git", ["--git-dir", gitdir, "rev-list", "--objects", "--no-object-names", old], { encoding: "utf8" }); expect(objects.status).toBe(0);
    const ancient = new Date(Date.now() - 40 * 86_400_000);
    for (const hash of objects.stdout.trim().split("\n")) utimesSync(join(gitdir, "objects", hash.slice(0,2), hash.slice(2)), ancient, ancient);
    await snapshot.cleanup();
    const shown = spawnSync("git", ["--git-dir", gitdir, "show", `${old}:note.txt`], { encoding: "utf8" });
    expect(shown.status, shown.stderr).toBe(0); expect(shown.stdout).toBe("restorable earlier version");
  } finally { rmSync(root, { recursive: true, force: true }); }
});
