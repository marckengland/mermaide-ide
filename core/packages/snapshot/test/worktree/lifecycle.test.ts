import { createServer } from "node:net";
import { existsSync } from "node:fs";
import { mkdir, readFile, rename, rm, symlink, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { WorktreeManager } from "../../src/worktree/manager.ts";
import { fixture, git } from "./fixture.ts";

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => { for (const dispose of cleanup.splice(0).reverse()) await dispose(); });
async function setup(...args: Parameters<typeof fixture>) { const value = await fixture(...args); cleanup.push(() => value.dispose()); return value; }

describe("managed task worktrees", () => {
  it("creates an isolated task branch under the data directory without copying dirty source files", async () => {
    const h = await setup(), before = (await git(h.workspace, "rev-parse", "HEAD")).trim();
    await writeFile(path.join(h.workspace, "hello.txt"), "user change\n");
    await writeFile(path.join(h.workspace, "untracked.txt"), "keep this\n");
    const task = await h.manager.prepare({ spec: "shop", task: "1.1" });
    expect(task.status).toBe("ready"); expect(task.branch).toBe("mermaide/shop/1.1");
    expect(task.root?.startsWith(path.join(h.dataDir, "worktrees") + path.sep)).toBe(true);
    expect((await git(task.root!, "branch", "--show-current")).trim()).toBe(task.branch);
    expect(await readFile(path.join(task.root!, "hello.txt"), "utf8")).toBe("original\n");
    expect(existsSync(path.join(task.root!, "untracked.txt"))).toBe(false);
    expect(await readFile(path.join(h.workspace, "hello.txt"), "utf8")).toBe("user change\n");
    expect(await readFile(path.join(h.workspace, "untracked.txt"), "utf8")).toBe("keep this\n");
    expect((await git(h.workspace, "rev-parse", "HEAD")).trim()).toBe(before);
    expect(task.environment.PORT).toBe(String(task.portBase)); expect(task.environment.MERMAIDE_PORT_BASE).toBe(String(task.portBase));
  });

  it("admits three worktrees by default and drains queued tasks in order when one enters review", async () => {
    const h = await setup();
    const tasks: Awaited<ReturnType<typeof h.manager.prepare>>[] = [];
    for (const task of ["1", "2", "3", "4", "5"]) tasks.push(await h.manager.prepare({ spec: "queue", task }));
    expect(tasks.map(task => task.status)).toEqual(["ready", "ready", "ready", "queued", "queued"]);
    expect(tasks[3]!.root).toBeNull(); expect(tasks[3]!.portBase).toBeNull();
    await h.manager.complete(tasks[0]!.id);
    const after = await h.manager.list();
    expect(after.find(task => task.id === tasks[0]!.id)?.status).toBe("in_review");
    expect(after.find(task => task.id === tasks[3]!.id)?.status).toBe("ready");
    expect(after.find(task => task.id === tasks[4]!.id)?.status).toBe("queued");
    const claims = after.filter(task => task.portBase !== null).map(task => task.portBase);
    expect(new Set(claims).size).toBe(4);
    expect((await h.manager.settings()).concurrency).toBe(3);
  });

  it("serializes concurrent admissions without reusing slots or ports", async () => {
    const h = await setup();
    await h.manager.configure({ concurrency: 2, basePort: 31000 });
    const records = await Promise.all(["a", "b", "c", "d"].map(task => h.manager.prepare({ spec: "concurrent", task })));
    expect(records.filter(task => task.status === "ready")).toHaveLength(2);
    expect(records.filter(task => task.status === "queued")).toHaveLength(2);
    expect(new Set(records.map(task => task.id)).size).toBe(4);
    const ports = records.filter(task => task.portBase !== null).map(task => task.portBase!);
    expect(Math.abs(ports[0]! - ports[1]!)).toBeGreaterThanOrEqual(10);
  });

  it("persists ownership, capacity, and queued requests across manager restart", async () => {
    const h = await setup();
    await h.manager.configure({ concurrency: 1, basePort: 32000 });
    const first = await h.manager.prepare({ spec: "restart", task: "a" });
    const second = await h.manager.prepare({ spec: "restart", task: "b" });
    await h.manager.close();
    const reopened = await WorktreeManager.open(h.input); cleanup.push(() => reopened.close());
    expect(await reopened.settings()).toEqual({ concurrency: 1, basePort: 32000 });
    expect((await reopened.list()).map(task => task.id)).toEqual([first.id, second.id]);
    await reopened.complete(first.id);
    expect((await reopened.list()).find(task => task.id === second.id)?.status).toBe("ready");
    expect(await readFile(path.join(first.root!, "hello.txt"), "utf8")).toBe("original\n");
  });

  it("refuses a branch that existed before the request without changing it", async () => {
    const h = await setup();
    await git(h.workspace, "branch", "mermaide/existing/task");
    const before = await git(h.workspace, "show-ref", "refs/heads/mermaide/existing/task");
    await expect(h.manager.prepare({ spec: "existing", task: "task" })).rejects.toThrow(/branch|exists|owned/i);
    expect(await git(h.workspace, "show-ref", "refs/heads/mermaide/existing/task")).toBe(before);
    expect(await h.manager.list()).toEqual([]);
  });

  it.each(["../escape", "a/b", "a..b", "--help", "a.lock"])("rejects an unsafe task identity %s", async task => {
    const h = await setup();
    await expect(h.manager.prepare({ spec: "safe", task })).rejects.toThrow(/identity|name|task|invalid/i);
    expect(await h.manager.list()).toEqual([]);
  });

  it("maps named project ports into the assigned ten-port block", async () => {
    const h = await setup({ projectPorts: () => ({ devPort: 5173, ports: { api: 5174, web: 5173 } }) });
    await h.manager.configure({ concurrency: 3, basePort: 33000 });
    const task = await h.manager.prepare({ spec: "ports", task: "names" });
    expect(task.environment.MERMAIDE_PORT_API).toBe(String(task.portBase! + 1));
    expect(task.environment.MERMAIDE_PORT_WEB).toBe(String(task.portBase));
  });

  it("refuses named ports outside a block and names that normalize to the same environment key", async () => {
    const outside = await setup({ projectPorts: () => ({ devPort: 3000, ports: { database: 5432 } }) });
    await expect(outside.manager.prepare({ spec: "ports", task: "outside" })).rejects.toThrow(/port|block/i);
    expect(await outside.manager.list()).toEqual([]);
    const collision = await setup({ projectPorts: () => ({ devPort: 3000, ports: { api: 3001, API: 3002 } }) });
    await expect(collision.manager.prepare({ spec: "ports", task: "collision" })).rejects.toThrow(/port|name|collision/i);
    expect(await collision.manager.list()).toEqual([]);
  });

  it("skips a block occupied by an unrelated local server", async () => {
    const h = await setup(), listener = createServer();
    let address = listener.address();
    for (let candidate = 32000; candidate < 32128; candidate++) {
      const bound = await new Promise<boolean>((resolve, reject) => {
        const onError = (error: NodeJS.ErrnoException) => { listener.off("listening", onListening); if (["EADDRINUSE", "EACCES"].includes(error.code ?? "")) resolve(false); else reject(error); };
        const onListening = () => { listener.off("error", onError); resolve(true); };
        listener.once("error", onError); listener.once("listening", onListening); listener.listen(candidate, "127.0.0.1");
      });
      if (bound) { address = listener.address(); break; }
    }
    if (!address || typeof address === "string") throw new Error("TCP fixture could not bind within the test range");
    cleanup.push(() => new Promise<void>((resolve, reject) => listener.close(error => error ? reject(error) : resolve())));
    const basePort = address.port;
    await h.manager.configure({ concurrency: 1, basePort });
    const task = await h.manager.prepare({ spec: "ports", task: "occupied" });
    expect(task.status).toBe("ready");
    expect(address.port >= task.portBase! && address.port < task.portBase! + 10).toBe(false);
  });

  it("refuses linked Git metadata and never executes a configured checkout filter", async () => {
    const linked = await setup(), outside = path.join(linked.root, "external-git");
    await rename(path.join(linked.workspace, ".git"), outside);
    await symlink(outside, path.join(linked.workspace, ".git"), process.platform === "win32" ? "junction" : "dir");
    await expect(linked.manager.prepare({ spec: "safe", task: "linked" })).rejects.toThrow(/Git|metadata|repository/i);
    const filtered = await setup(), marker = path.join(filtered.root, "filter-ran");
    await writeFile(path.join(filtered.workspace, ".gitattributes"), "hello.txt filter=evil\n");
    await git(filtered.workspace, "add", ".gitattributes"); await git(filtered.workspace, "commit", "-m", "Filter attribute fixture");
    const script = path.join(filtered.root, "filter.cjs");
    await writeFile(script, `require('node:fs').writeFileSync(${JSON.stringify(marker)},'executed');`);
    await git(filtered.workspace, "config", "filter.evil.smudge", `${JSON.stringify(process.execPath)} ${JSON.stringify(script)}`);
    await expect(filtered.manager.prepare({ spec: "safe", task: "filter" })).rejects.toThrow(/Git|helper|filter|configuration/i);
    expect(existsSync(marker)).toBe(false); expect(await filtered.manager.list()).toEqual([]);
  });

  it("refuses a symlinked managed data directory without writing through it", async () => {
    const h = await setup(), outside = path.join(h.root, "outside"); await h.manager.close();
    await mkdir(outside); await writeFile(path.join(outside, "canary"), "keep");
    await rm(path.join(h.dataDir, "worktrees"), { recursive: true, force: true });
    await symlink(outside, path.join(h.dataDir, "worktrees"), process.platform === "win32" ? "junction" : "dir");
    await expect(WorktreeManager.open(h.input)).rejects.toThrow(/directory|link|owned|unsafe/i);
    expect(await readFile(path.join(outside, "canary"), "utf8")).toBe("keep");
    expect(existsSync(path.join(outside, "state.json"))).toBe(false);
  });

  it("refuses external object storage and linked descendants within Git metadata", async () => {
    const h = await setup(), outside = path.join(h.root, "outside");
    await mkdir(outside);
    const info = path.join(h.workspace, ".git", "objects", "info");
    await mkdir(info, { recursive: true });
    const alternates = path.join(info, "alternates");
    await writeFile(alternates, `${outside}\n`);
    await expect(h.manager.prepare({ spec: "safe", task: "alternate" })).rejects.toThrow(/external Git object stores/i);
    await unlink(alternates);

    await symlink(outside, path.join(h.workspace, ".git", "objects", "linked"), process.platform === "win32" ? "junction" : "dir");
    await expect(h.manager.prepare({ spec: "safe", task: "linked-objects" })).rejects.toThrow(/Git metadata is linked/i);
    expect(await h.manager.list()).toEqual([]);
  });
});
