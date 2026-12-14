import { SessionId, type EventEnvelope } from "@mermaide/protocol";
import { createSessionStore, createTurnStore, migrate, openDatabase } from "@mermaide/storage";
import { describe, expect, it } from "vitest";
import { Engine, EventBus, timeSortableId } from "../src/index.ts";

const newEngine = (clock: () => number = () => Date.parse("2026-09-26T12:00:00Z")) => {
  const db = openDatabase(":memory:");
  migrate(db);
  return new Engine({ sessions: createSessionStore(db), turns: createTurnStore(db), clock });
};

describe("sessions", () => {
  it("creates a session with defaults, stores it, and emits session.created", () => {
    const engine = newEngine();
    const seen: EventEnvelope[] = [];
    engine.events.subscribe((event) => seen.push(event));
    const created = engine.createSession({});
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    expect(created.value).toMatchObject({ title: "New session", type: "vibe", mode: "autopilot", status: "idle", createdAt: "2026-09-26T12:00:00.000Z" });
    expect(engine.getSession(created.value.id)).toEqual({ ok: true, value: created.value });
    expect(seen).toEqual([{ seq: 1, schemaVersion: 1, type: "session.created", at: "2026-09-26T12:00:00.000Z", data: { sessionId: created.value.id } }]);
  });

  it("rejects invalid input with a readable message and stores nothing", () => {
    const engine = newEngine();
    expect(engine.createSession({ mode: "yolo" })).toEqual({ ok: false, error: { kind: "invalid_input", message: expect.stringContaining("mode") } });
    expect(engine.createSession({ extra: true })).toMatchObject({ ok: false, error: { kind: "invalid_input" } });
    expect(engine.listSessions()).toEqual([]);
  });

  it("reports a missing session as not_found", () => {
    const id = SessionId.parse("ses_00000000000000000000000000");
    expect(newEngine().getSession(id)).toEqual({ ok: false, error: { kind: "not_found", message: `No session ${id}` } });
  });

  it("lists sessions newest first", () => {
    let now = Date.parse("2026-09-26T12:00:00Z");
    const engine = newEngine(() => (now += 1000));
    const a = engine.createSession({ title: "a" });
    const b = engine.createSession({ title: "b" });
    expect(engine.listSessions().map((s) => s.title)).toEqual(["b", "a"]);
    expect(a.ok && b.ok).toBe(true);
  });
});

describe("ids", () => {
  it("are 26 base32 characters and sort by time", () => {
    const earlier = timeSortableId(Date.parse("2026-01-01T00:00:00Z"));
    const later = timeSortableId(Date.parse("2026-09-26T00:00:00Z"));
    expect(earlier).toMatch(/^[0-9a-hjkmnp-tv-z]{26}$/);
    expect(earlier.slice(0, 10) < later.slice(0, 10)).toBe(true);
  });
});

describe("event bus", () => {
  it("numbers events, keeps only the last `capacity`, and replays since a seq", () => {
    const bus = new EventBus({ capacity: 3, clock: () => 0 });
    for (let i = 0; i < 5; i++) bus.emit({ type: "session.created", data: { sessionId: `s${i}` } });
    expect(bus.lastSeq).toBe(5);
    expect(bus.oldestSeq).toBe(3);
    expect(bus.since(3).map((e) => e.seq)).toEqual([4, 5]);
  });

  it("stops delivering after unsubscribe", () => {
    const bus = new EventBus({ capacity: 10, clock: () => 0 });
    const seen: number[] = [];
    const off = bus.subscribe((e) => seen.push(e.seq));
    bus.emit({ type: "session.created", data: { sessionId: "a" } });
    off();
    bus.emit({ type: "session.created", data: { sessionId: "b" } });
    expect(seen).toEqual([1]);
  });
});
