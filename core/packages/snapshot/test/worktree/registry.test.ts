import { existsSync } from "node:fs";
import { mkdtemp, mkdir, readFile, realpath, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { WorktreeManager } from "../../src/worktree/manager.ts";
import { fixture, git } from "./fixture.ts";

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => { for (const dispose of cleanup.splice(0).reverse()) await dispose(); });
async function setup() { const h = await fixture(); cleanup.push(() => h.dispose()); return h; }

it("uses one registry for canonical workspace aliases", async () => {
  const h = await setup(), alias = path.join(h.root, "repository-alias");
  await symlink(h.workspace, alias, process.platform === "win32" ? "junction" : "dir");
  const second = await WorktreeManager.open({ ...h.input, workspace: alias }); cleanup.push(() => second.close());
  const task = await h.manager.prepare({ spec: "alias", task: "one" });
  expect((await second.list()).map(value => value.id)).toEqual([task.id]);
  await expect(second.prepare({ spec: "alias", task: "one" })).rejects.toThrow(/exists|owned/i);
});

it("coordinates independent manager instances through the durable lock", async () => {
  const h = await setup(), second = await WorktreeManager.open(h.input); cleanup.push(() => second.close());
  await h.manager.configure({ concurrency: 1, basePort: 34000 });
  await Promise.all([h.manager.prepare({ spec: "two", task: "a" }), second.prepare({ spec: "two", task: "b" })]);
  const records = await h.manager.list();
  expect(records.filter(record => record.status === "ready")).toHaveLength(1);
  expect(records.filter(record => record.status === "queued")).toHaveLength(1);
  expect((await second.list()).map(record => record.id)).toEqual(records.map(record => record.id));
});

it("retains a branch created by another actor while its task was queued", async () => {
  const h = await setup(); await h.manager.configure({ concurrency: 1, basePort: 35000 });
  const first = await h.manager.prepare({ spec: "race", task: "first" });
  const queued = await h.manager.prepare({ spec: "race", task: "second" });
  await git(h.workspace, "branch", queued.branch);
  const before = await git(h.workspace, "show-ref", `refs/heads/${queued.branch}`);
  await h.manager.complete(first.id);
  const after = (await h.manager.list()).find(record => record.id === queued.id)!;
  expect(after.status).toBe("failed"); expect(after.ownsBranch).toBe(false);
  expect(await git(h.workspace, "show-ref", `refs/heads/${queued.branch}`)).toBe(before);
  expect(await readFile(path.join(h.workspace, "hello.txt"), "utf8")).toBe("original\n");
});

it("does not reconstruct lost ownership from existing task directories", async () => {
  const h = await setup(), task = await h.manager.prepare({ spec: "lost", task: "record" });
  await h.manager.close(); await unlink(path.join(path.dirname(task.root!), "state.json"));
  await expect(WorktreeManager.open(h.input)).rejects.toThrow(/registry|recovery|resources/i);
  expect(existsSync(task.root!)).toBe(true);
  expect((await git(task.root!, "branch", "--show-current")).trim()).toBe(task.branch);
});

it("rejects injected environment fields in a persisted record", async () => {
  const h = await setup(), task = await h.manager.prepare({ spec: "registry", task: "environment" });
  await h.manager.close();
  const file = path.join(path.dirname(task.root!), "state.json");
  const state = JSON.parse(await readFile(file, "utf8")) as { records: { environment: Record<string, string> }[] };
  state.records[0]!.environment.GIT_CONFIG_GLOBAL = "1234";
  await writeFile(file, JSON.stringify(state));
  await expect(WorktreeManager.open(h.input)).rejects.toThrow(/environment|registry/i);
  expect(await readFile(path.join(task.root!, "hello.txt"), "utf8")).toBe("original\n");
});

it("keeps non-Git Core startup available and refuses only worktree preparation", async () => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "mermaide-worktree-nongit-")));
  const workspace = path.join(root, "workspace"); await mkdir(workspace);
  const manager = await WorktreeManager.open({ workspace, dataDir: path.join(root, "data"), readAllowed: () => true });
  cleanup.push(async () => { await manager.close(); await rm(root, { recursive: true, force: true }); });
  expect(await manager.list()).toEqual([]);
  await expect(manager.prepare({ spec: "plain", task: "one" })).rejects.toThrow(/repository|Git|git/i);
  expect(existsSync(path.join(workspace, ".git"))).toBe(false);
});
