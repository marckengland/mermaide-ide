import { describe, expect, it } from "vitest";
import { WorkerActivity } from "../src/board-activity.ts";

function fixture() {
  let now = 1_000;
  const activity = new WorkerActivity({ now: () => now, timeout: 60_000 });
  activity.begin("turn-1");
  return { activity, advance: (ms: number) => { now += ms; } };
}

describe("worker activity (R21.5–R21.6)", () => {
  it("does not rearm a silent episode when the same turn only reconnects", () => {
    const h = fixture(); h.advance(60_000); expect(h.activity.tick()).toBe(true);
    h.activity.disconnected(); h.activity.begin("turn-1"); h.activity.syncTools("turn-1", []);
    expect(h.activity.tick()).toBe(false); expect(h.activity.snapshot().episode).toBe(1);
    h.activity.progress("turn-1"); h.advance(60_000);
    expect(h.activity.tick()).toBe(true); expect(h.activity.snapshot().episode).toBe(2);
  });
  it("hydrates tool metadata without making polling a progress event", () => {
    const h = fixture();
    h.activity.syncTools("turn-1", [{ id: "call", name: "shell" }]);
    h.advance(120_000);
    h.activity.syncTools("turn-1", [{ id: "call", name: "shell" }]);
    expect(h.activity.snapshot()).toMatchObject({ kind: "tool", silentMs: 120_000 });
    h.activity.syncTools("turn-1", []);
    expect(h.activity.tick()).toBe(true);
  });
  it("reports a known running tool without treating quiet execution as a stall", () => {
    const h = fixture();
    h.activity.tool("turn-1", "call-1", "shell", "running");
    h.advance(600_000);
    expect(h.activity.tick()).toBe(false);
    expect(h.activity.snapshot()).toMatchObject({ kind: "tool", operation: "shell", stalled: false });
    h.activity.tool("turn-1", "call-1", "shell", "completed");
    expect(h.activity.snapshot()).toMatchObject({ kind: "working", operation: null });
  });

  it("notifies once per silent episode and rearms only after real progress", () => {
    const h = fixture();
    h.advance(60_000);
    expect(h.activity.tick()).toBe(true);
    expect(h.activity.tick()).toBe(false);
    expect(h.activity.snapshot()).toMatchObject({ stalled: true, episode: 1 });
    h.advance(300_000);
    expect(h.activity.tick()).toBe(false);
    h.activity.progress("turn-1");
    expect(h.activity.snapshot()).toMatchObject({ stalled: false });
    h.advance(60_000);
    expect(h.activity.tick()).toBe(true);
    expect(h.activity.snapshot().episode).toBe(2);
  });

  it("suppresses advisory alerts during user waits, disconnection and completed work", () => {
    const h = fixture();
    for (const kind of ["permission", "question", "budget", "verification"] as const) {
      h.activity.waiting("turn-1", kind);
      h.advance(120_000);
      expect(h.activity.tick()).toBe(false);
      expect(h.activity.snapshot().kind).toBe(kind);
    }
    h.activity.disconnected();
    h.advance(120_000);
    expect(h.activity.tick()).toBe(false);
    expect(h.activity.snapshot().kind).toBe("disconnected");
    h.activity.finish("turn-1");
    expect(h.activity.snapshot().kind).toBe("idle");
    expect(h.activity.tick()).toBe(false);
  });

  it("ignores stale turns and repeat observations without rearming", () => {
    const h = fixture();
    h.activity.begin("turn-2");
    h.activity.tool("turn-1", "old", "shell", "running");
    h.activity.progress("turn-1");
    h.advance(60_000);
    expect(h.activity.tick()).toBe(true);
    h.activity.begin("turn-2");
    expect(h.activity.tick()).toBe(false);
    expect(h.activity.snapshot().kind).toBe("working");
    expect(h.activity.snapshot().stalled).toBe(true);
  });

  it("clamps clock rollback, bounds tool metadata and forgets completed tools", () => {
    const h = fixture();
    h.advance(-10_000);
    expect(h.activity.snapshot().silentMs).toBe(0);
    h.activity.tool("turn-1", "call", "shell\nunsafe", "running");
    expect(h.activity.snapshot().operation).toBe("tool");
    h.activity.tool("turn-1", "call", "shell", "failed");
    expect(h.activity.snapshot().operation).toBeNull();
    expect(JSON.stringify(h.activity.snapshot())).not.toContain("unsafe");
  });
});
