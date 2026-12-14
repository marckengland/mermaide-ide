import { describe, expect, it } from "vitest";
import { selectSessionRetention, selectSnapshotRetention, selectFileRetention } from "../src/lifecycle/retention.ts";

const now = Date.parse("2026-11-03T00:00:00Z"), day = 86_400_000;
describe("reviewed retention selection", () => {
  it("keeps pinned, nonterminal and pending-attention families together and orders expired families oldest first", () => {
    const row = (id: string, age: number, extra = {}) => ({ id, parentId: null, updatedMs: now - age * day, pinned: false, active: false, ...extra });
    const selected = selectSessionRetention([
      row("old", 400), row("parent", 300), row("child", 250, { parentId: "parent" }),
      row("pin-parent", 500), row("pin", 500, { parentId: "pin-parent", pinned: true }),
      row("active", 600, { active: true }), row("recent-parent", 600), row("recent-child", 1, { parentId: "recent-parent" }),
    ], { now, days: 180, all: false });
    expect(selected.remove.map((x) => x.id)).toEqual(["old", "parent", "child"]);
    expect(selected.keep.map((x) => x.id).sort()).toEqual(["active", "pin", "pin-parent", "recent-child", "recent-parent"]);
    expect(selectSessionRetention([row("forever", 999)], { now, days: null, all: false }).remove).toEqual([]);
  });
  it("combines snapshot count, age and bytes oldest first without deleting protected trees", () => {
    const rows = [
      { id: "old", atMs: now - 8 * day, bytes: 10, protected: false },
      { id: "count", atMs: now - 3 * day, bytes: 30, protected: false },
      { id: "size", atMs: now - 2 * day, bytes: 40, protected: false },
      { id: "new", atMs: now - day, bytes: 40, protected: false },
      { id: "pinned", atMs: now - 20 * day, bytes: 5, protected: true },
    ];
    const result = selectSnapshotRetention(rows, { now, count: 3, days: 7, maxBytes: 50, all: false });
    expect(result.remove.map((x) => x.id)).toEqual(["old", "count", "size"]);
    expect(result.keep.map((x) => x.id).sort()).toEqual(["new", "pinned"]);
    expect(selectSnapshotRetention(rows, { now, count: 0, days: 0, maxBytes: 0, all: true }).keep.map((x) => x.id)).toEqual(["pinned"]);
  });
  it("uses last-use time for caches and treats unknown or future dates conservatively", () => {
    const rows = [{ id: "old", atMs: now - 100 * day }, { id: "used", atMs: now - day }, { id: "unknown", atMs: null }, { id: "future", atMs: now + day }];
    expect(selectFileRetention(rows, { now, days: 90, all: false }).remove.map((x) => x.id)).toEqual(["old"]);
    expect(selectFileRetention(rows, { now, days: 14, all: false }).keep.map((x) => x.id).sort()).toEqual(["future", "unknown", "used"]);
  });
});
