import { createHash } from "node:crypto";
import { createCompactionStore, createSessionStore, createTurnStore, migrate, openDatabase } from "@mermaide/storage";
import { expect, it } from "vitest";
import { Engine, noHooks } from "../src/index.ts";
import { ScriptedModel, stop, text } from "./support/scripted.ts";

async function fixture(where: "capture" | "hook") {
  const db = openDatabase(":memory:"); migrate(db); const turns = createTurnStore(db), store = createCompactionStore(db);
  const long = Array.from({ length: 400 }, (_, index) => createHash("sha256").update(String(index)).digest("hex")).join("\n");
  const model = new ScriptedModel([[text(long), stop], [text(long), stop], [text("Newest user message remains."), stop]]);
  let blocking = false, began!: () => void, release!: () => void, summaries = 0;
  const started = new Promise<void>((resolve) => { began = resolve; }), gate = new Promise<void>((resolve) => { release = resolve; });
  const block = async () => { if (blocking) { began(); await gate; } };
  const engine = new Engine({ sessions: createSessionStore(db), turns, model,
    hooks: { ...noHooks, preCompact: async () => { if (where === "hook") await block(); } },
    compaction: { store, summarize: async () => { summaries++; return { summary: "Short safe summary." }; }, protectedContext: async () => { if (where === "capture") await block(); return {}; } },
  });
  const session = engine.createSession({}); if (!session.ok) throw new Error("Session missing");
  let last;
  for (const prompt of ["Preserve task 6.6 and all original messages.", "Keep the current user constraints."]) { last = engine.turns.submit(session.value.id, { prompt }); await engine.turns.whenIdle(); }
  if (!last?.ok) throw new Error("Turn missing"); blocking = true;
  return { db, turns, store, engine, model, id: session.value.id, last: last.value.id, started, release, summaries: () => summaries };
}
async function bounded<T>(promise: Promise<T>): Promise<T | "hung"> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try { return await Promise.race([promise, new Promise<"hung">((resolve) => { timer = setTimeout(() => resolve("hung"), 250); })]); }
  finally { if (timer) clearTimeout(timer); }
}

it.each(["capture", "hook"] as const)("cancels a noncooperative %s and releases the reservation before it finishes", async (where) => {
  const h = await fixture(where);
  try {
    const compacting = h.engine.turns.compactSession(h.id); await h.started; h.engine.abort(h.last);
    expect(await bounded(compacting)).toEqual({ ok: true, value: { compacted: false } });
    const newest = h.engine.turns.submit(h.id, { prompt: "The newest message must not be lost after cancellation." }); expect(newest.ok).toBe(true);
    h.release(); await h.engine.turns.whenIdle(); await new Promise<void>((resolve) => setImmediate(resolve));
    expect(h.summaries()).toBe(0); expect(h.store.current(h.id)).toBeNull();
    expect(h.model.requests).toHaveLength(3);
    expect(JSON.stringify(h.turns.storedMessages(h.id))).toContain("The newest message must not be lost after cancellation.");
  } finally { h.release(); await h.engine.close(); h.db.close(); }
});

it("shuts down while protected capture ignores cancellation without waiting for its promise", async () => {
  const h = await fixture("capture");
  try {
    const compacting = h.engine.turns.compactSession(h.id); await h.started;
    expect(await bounded(h.engine.close().then(() => "closed"))).toBe("closed");
    expect(await bounded(compacting)).toEqual({ ok: true, value: { compacted: false } });
    expect(h.store.current(h.id)).toBeNull(); expect(h.summaries()).toBe(0);
  } finally { h.release(); await h.engine.close(); await new Promise<void>((resolve) => setImmediate(resolve)); h.db.close(); }
});
