import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { gunzipSync } from "node:zlib";
import { afterEach, expect, it } from "vitest";
import { exportData, verifyArchive } from "../src/lifecycle/archive.ts";
import { inspectStorage } from "../src/lifecycle/inventory.ts";

const rootsToRemove: string[] = [];
afterEach(async () => { for (const root of rootsToRemove.splice(0)) await rm(root, { recursive: true, force: true }); });
async function fixture() {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "mermaide-worktree-archive-"))); rootsToRemove.push(root);
  const dataDir = path.join(root, "data"), configDir = path.join(root, "config");
  const worktree = path.join(dataDir, "worktrees", "a".repeat(32), "owned-task");
  await mkdir(worktree, { recursive: true }); await mkdir(configDir);
  await writeFile(path.join(configDir, "note.md"), "SHARED_NOTE_CANARY\n");
  await writeFile(path.join(worktree, ".git"), "gitdir: /another/machine/project/.git/worktrees/task\n");
  await writeFile(path.join(worktree, "project.ts"), "WORKTREE_PRIVATE_CODE_CANARY\n");
  return { root, dataDir, configDir, worktree };
}

it("omits project worktrees and their local Git pointers from portable exports", async () => {
  const h = await fixture(), archive = path.join(h.root, "backup.gz");
  await exportData(h, archive); await verifyArchive(archive);
  const records = gunzipSync(await readFile(archive)).toString("utf8").trim().split("\n").map(line => JSON.parse(line) as { type: string; root?: string; path?: string; data?: string; reason?: string });
  const bodies = records.filter(record => record.type === "chunk").map(record => Buffer.from(record.data!, "base64").toString("utf8")).join("");
  expect(bodies).toContain("SHARED_NOTE_CANARY");
  expect(bodies).not.toContain("WORKTREE_PRIVATE_CODE_CANARY");
  expect(bodies).not.toContain("/another/machine/project/");
  expect(records.some(record => record.type === "file" && record.root === "data" && record.path?.startsWith("worktrees/"))).toBe(false);
  expect(records).toContainEqual({ type: "omit", root: "data", path: "worktrees", reason: expect.stringMatching(/worktree|machine.local/i) });
});

it("keeps omitted worktree contents out of the export inventory bound without hiding them from normal usage", async () => {
  const h = await fixture();
  for (let index = 0; index < 10; index++) await writeFile(path.join(h.worktree, `file-${index}.txt`), "local project bytes\n");
  const normal = await inspectStorage(h, { maxEntries: 5 }); expect(normal.complete).toBe(false);
  const portable = await inspectStorage(h, { maxEntries: 5, omitWorktrees: true });
  expect(portable.complete).toBe(true);
  expect(portable.entries.some(entry => entry.root === "data" && entry.relativePath === "worktrees")).toBe(true);
  expect(portable.entries.some(entry => entry.root === "data" && entry.relativePath.startsWith("worktrees/"))).toBe(false);
  const full = await inspectStorage(h);
  expect(full.complete).toBe(true); expect(full.entries.some(entry => entry.relativePath.endsWith("project.ts"))).toBe(true);
});
