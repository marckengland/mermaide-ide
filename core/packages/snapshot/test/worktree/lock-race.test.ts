import { expect, it, vi } from "vitest";
import { WorktreeManager, WorktreeError } from "../../src/worktree/manager.ts";
import { fixture } from "./fixture.ts";

const control = vi.hoisted(() => ({ changed: undefined as (() => void) | undefined }));
vi.mock("../../src/worktree/git.ts", async original => {
  const actual = await original<typeof import("../../src/worktree/git.ts")>();
  return { ...actual, smallFile: async (file: string, limit?: number) => {
    if (file.endsWith("mutation.lock") && control.changed) { const changed = control.changed; control.changed = undefined; changed(); throw new WorktreeError("conflict", "An owned file changed during inspection."); }
    return actual.smallFile(file, limit);
  } };
});

it("retries a lock changed during inspection without admitting two owners", async () => {
  let enter!: () => void, release!: () => void;
  const entered = new Promise<void>(resolve => { enter = resolve; }), held = new Promise<void>(resolve => { release = resolve; });
  const h = await fixture({ projectPorts: async () => { enter(); await held; return {}; } });
  const second = await WorktreeManager.open(h.input);
  try {
    await h.manager.configure({ concurrency: 1, basePort: 34000 });
    const first = h.manager.prepare({ spec: "lock-race", task: "first" }); await entered;
    let changed = false; control.changed = () => { changed = true; release(); };
    await Promise.all([first, second.prepare({ spec: "lock-race", task: "second" })]);
    expect(changed).toBe(true);
    const records = await h.manager.list();
    expect(records.filter(record => record.status === "ready")).toHaveLength(1);
    expect(records.filter(record => record.status === "queued")).toHaveLength(1);
    expect((await second.list()).map(record => record.id)).toEqual(records.map(record => record.id));
  } finally { release(); control.changed = undefined; await second.close(); await h.dispose(); }
});
