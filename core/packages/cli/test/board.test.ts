import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { BoardQueueRequest, WorktreeTask } from "@mermaide/protocol";
import { TaskBoard, type BoardWorker } from "../src/board.ts";
import { Redactor } from "@mermaide/policy";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), "mermaide-board-"));
  cleanups.push(() => rm(directory, { force: true, recursive: true }));
  let trusted = false, changed = false, calls = 0, completed: boolean | null = null, active = false;
  const executions = new Map<string, string>();
  const records: WorktreeTask[] = [];
  const worker: BoardWorker = {
    inspect: async job => ({ ready: trusted, reason: trusted ? null : "Review workspace configuration and project commands.", active: active && executions.has(job.id) ? { operationKey: executions.get(job.id)!, turn: "turn-1", updated: "1", waiting: null } : null, receipt: completed === null ? null : { operationKey: job.executionKey, passed: completed, model: "fake/model", durationMs: 100 }, cost: { usd: null, complete: false } }),
    start: async job => { calls++; executions.set(job.id, job.executionKey); active = true; },
    stop: async key => { if (![...executions.values()].includes(key)) throw new Error("stale execution"); for (const [id, value] of executions) if (value === key) executions.delete(id); }, close: async () => {},
  };
  const input = {
    file: join(directory, "board.json"), workspace: directory,
    source: {
      candidates: async () => [{ spec: "demo", root: ".kiro/specs" as const, tasks: [{ id: "1.1", title: "One" }, { id: "1.2", title: "Two" }] }],
      capture: async () => changed ? "changed" : "a".repeat(64),
    },
    worktrees: {
      inventory: async () => ({ settings: { concurrency: 3, basePort: 3000 }, tasks: records }),
      prepare: async ({ spec, task }: { spec: string; task: string }) => {
        const record: WorktreeTask = { id: "wt_" + randomUUID().replaceAll("-", ""), spec, task, branch: `mermaide/${spec}/${task}`, base: "a".repeat(40), root: join(directory, task), status: "ready", portBase: 3000 + records.length * 10, environment: {}, createdAt: new Date().toISOString(), error: null, mergedCommit: null };
        records.push(record); return record;
      },
      complete: async (id: string) => { const item = records.find(item => item.id === id)!; item.status = "in_review"; return item; },
    },
    connect: async () => worker,
    allowed: () => true,
    emit: () => {},
  };
  const board = await TaskBoard.open(input);
  cleanups.push(() => board.close());
  const queue: BoardQueueRequest = { spec: "demo", root: ".kiro/specs", tasks: ["1.1", "1.2"], independent: true };
  return { board, input, queue, records, calls: () => calls, trust: () => { trusted = true; }, change: () => { changed = true; }, finish: (passed = true) => { completed = passed; active = false; }, workerRetry: () => { active = true; } };
}

describe("durable independent task board", () => {
  it("recovers removal of a cancelled queue claim without preparing or executing it again", async () => {
    const h = await fixture(); await h.board.queue({ ...h.queue, tasks: ["1.1"] }); await h.board.tick(); await h.board.close();
    h.records[0]!.status = "queued"; let failing = true, removals = 0;
    const input = { ...h.input, worktrees: { ...h.input.worktrees, remove: async (id: string) => { removals++; if (failing) throw new Error("interrupted queue removal"); h.records.splice(h.records.findIndex(record => record.id === id), 1); return { removed: true }; } } };
    const board = await TaskBoard.open(input), card = (await board.snapshot()).cards[0]!;
    await board.stop(card.id, card.executionKey!).catch(() => {}); await board.close(); failing = false;
    const restored = await TaskBoard.open(input); cleanups.push(() => restored.close()); await restored.tick();
    expect(removals).toBe(2); expect(h.records).toHaveLength(0); expect(h.calls()).toBe(0);
    expect((await restored.snapshot()).cards[0]).toMatchObject({ column: "waiting", canStop: false });
  });
  it("recovers cancellation cleanup after a failed release and parent restart", async () => {
    const h = await fixture(); await h.board.queue({ ...h.queue, tasks: ["1.1"] }); await h.board.tick();
    const card = (await h.board.snapshot()).cards[0]!, complete = h.input.worktrees.complete;
    h.input.worktrees.complete = async () => { throw new Error("interrupted capacity release"); };
    await h.board.stop(card.id, card.executionKey!).catch(() => {}); await h.board.close();
    h.input.worktrees.complete = complete;
    const restored = await TaskBoard.open(h.input); cleanups.push(() => restored.close()); await restored.tick();
    expect(h.records[0]?.status).toBe("in_review"); expect(h.calls()).toBe(0);
    expect((await restored.snapshot()).cards[0]).toMatchObject({ column: "waiting", canStop: false });
  });

  it("suppresses silence alerts for a pre-turn permission wait and tracks the first turn afterwards", async () => {
    const h = await fixture(); await h.board.close(); let now = 1000, started = false, waiting = true;
    const events: { type: string }[] = [];
    const worker: BoardWorker = { inspect: async job => ({ ready: true, reason: null, active: started ? { operationKey: job.executionKey, turn: waiting ? null : "first-turn", updated: waiting ? "" : "1", waiting: waiting ? "permission" : null } : null, receipt: null, cost: { usd: null, complete: false } }), start: async () => { started = true; }, stop: async () => {}, close: async () => {} };
    const board = await TaskBoard.open({ ...h.input, now: () => now, connect: async () => worker, emit: event => events.push(event) }); cleanups.push(() => board.close());
    await board.queue({ ...h.queue, tasks: ["1.1"] }); await board.tick(); now += 60_001; await board.tick();
    expect((await board.snapshot()).cards[0]).toMatchObject({ column: "waiting", activity: { kind: "permission", stalled: false } });
    expect(events.filter(event => event.type === "mermaide.board.stalled")).toHaveLength(0);
    waiting = false; await board.tick(); expect((await board.snapshot()).cards[0]).toMatchObject({ column: "working", activity: { kind: "working" } });
  });
  it("keeps long source names and identical task IDs in separate owned branches", async () => {
    const h = await fixture(), specs = ["s".repeat(80) + "a", "s".repeat(80) + "b"];
    h.input.source.candidates = async () => specs.map(spec => ({ spec, root: ".kiro/specs" as const, tasks: [{ id: "1.1", title: "Separate source" }] }));
    for (const spec of specs) await h.board.queue({ ...h.queue, spec, tasks: ["1.1"] });
    await h.board.tick();
    expect(h.records).toHaveLength(2);
    expect(new Set(h.records.map(record => record.spec)).size).toBe(2);
    expect(new Set((await h.board.snapshot()).cards.map(card => card.worktreeId)).size).toBe(2);
  });
  it("never passes protocol identity fields through the content redactor", async () => {
    const h = await fixture(); await h.board.close();
    const scanned: string[] = [];
    const board = await TaskBoard.open({ ...h.input, redact: text => { scanned.push(text); return text; } }); cleanups.push(() => board.close());
    await board.queue({ ...h.queue, tasks: ["1.1"] });
    expect(scanned.some(text => text.includes('"executionKey":'))).toBe(false);
  });
  it("redacts display text without corrupting opaque execution identities", async () => {
    const h = await fixture(); await h.board.close();
    const redactor = new Redactor();
    const board = await TaskBoard.open({ ...h.input, redact: text => redactor.redact(text).text }); cleanups.push(() => board.close());
    const snapshot = await board.queue({ ...h.queue, tasks: ["1.1"] });
    expect(snapshot.cards[0]?.executionKey).toMatch(/^[a-f0-9-]{36}$/);
  });
  it("shows a cancelled undispatched task as waiting and never prepares or starts it", async () => {
    const h = await fixture();
    await h.board.queue({ ...h.queue, tasks: ["1.1"] });
    const card = (await h.board.snapshot()).cards[0]!;
    await h.board.stop(card.id, card.executionKey!); await h.board.tick();
    expect((await h.board.snapshot()).cards[0]).toMatchObject({ column: "waiting", canStop: false });
    expect(h.records).toHaveLength(0); expect(h.calls()).toBe(0);
  });
  it("waits for worktree review, dispatches independent roots and requires a verified receipt before review", async () => {
    const h = await fixture();
    await h.board.queue(h.queue);
    await h.board.tick();
    expect(h.calls()).toBe(0);
    expect((await h.board.snapshot()).cards.map(card => card.column)).toEqual(["waiting", "waiting"]);
    expect(new Set(h.records.map(item => item.root)).size).toBe(2);
    expect(new Set(h.records.map(item => item.portBase)).size).toBe(2);
    h.trust(); await h.board.tick();
    expect(h.calls()).toBe(2);
    expect((await h.board.snapshot()).cards.every(card => card.column === "working")).toBe(true);
    h.finish(); await h.board.tick();
    expect((await h.board.snapshot()).cards.every(card => card.column === "review")).toBe(true);
    expect(h.records.every(item => item.status === "in_review")).toBe(true);
    expect((await h.board.snapshot()).cards[0]?.cost).toEqual({ usd: null, complete: false });
  });

  it("recovers durable dispatch intent without replaying ambiguous work after restart", async () => {
    const h = await fixture(); h.trust();
    await h.board.queue({ ...h.queue, tasks: ["1.1"] }); await h.board.tick();
    expect(h.calls()).toBe(1);
    await h.board.close();
    const restored = await TaskBoard.open(h.input); cleanups.push(() => restored.close());
    await restored.tick(); await restored.tick();
    expect(h.calls()).toBe(1);
    const card = (await restored.snapshot()).cards[0]!;
    await expect(restored.stop(card.id, randomUUID())).rejects.toThrow("execution");
    expect(h.calls()).toBe(1);
  });

  it("observes an explicitly retried worker after a failed receipt without redispatching it", async () => {
    const h = await fixture();
    h.trust();
    const queued = await h.board.queue({ ...h.queue, tasks: ["1.1"] });
    const executionKey = queued.cards[0]!.executionKey;
    await h.board.tick();
    h.finish(false);
    await h.board.tick();
    expect((await h.board.snapshot()).cards[0]).toMatchObject({ column: "waiting", canMerge: false, executionKey });
    await h.board.close();

    const restored = await TaskBoard.open(h.input);
    cleanups.push(() => restored.close());
    await restored.tick();
    expect(h.calls()).toBe(1);
    h.workerRetry();
    await restored.tick();
    expect((await restored.snapshot()).cards[0]).toMatchObject({ column: "working", canMerge: false, executionKey });
    h.finish();
    await restored.tick();
    expect(h.calls()).toBe(1);
    expect((await restored.snapshot()).cards[0]).toMatchObject({ column: "review", canMerge: true, executionKey });
  });

  it("rejects duplicates and changed approved inputs before provider dispatch", async () => {
    const h = await fixture();
    await h.board.queue(h.queue);
    await expect(h.board.queue(h.queue)).rejects.toThrow("already");
    h.trust(); h.change(); await h.board.tick();
    expect(h.calls()).toBe(0);
    expect((await h.board.snapshot()).cards.every(card => card.column === "waiting")).toBe(true);
  });
});
