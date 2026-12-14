import { createHash } from "node:crypto";
import { expect, it } from "vitest";
import { createCompactionStore, createSessionStore, createTurnStore, migrate, openDatabase } from "@mermaide/storage";
import { Engine, noHooks, type ModelRequest } from "../src/index.ts";
import { ScriptedModel, stop, text } from "./support/scripted.ts";

async function fixture(summarize: (request: ModelRequest) => Promise<unknown>) {
  const db = openDatabase(":memory:"); migrate(db);
  const turns = createTurnStore(db), store = createCompactionStore(db);
  const long = Array.from({ length: 400 }, (_, i) => createHash("sha256").update(String(i)).digest("hex")).join("\n");
  const model = new ScriptedModel([[text(long), stop], [text(long), stop]]);
  let hooks = 0;
  const engine = new Engine({ sessions: createSessionStore(db), turns, model, hooks: { ...noHooks, preCompact: async () => { hooks++; } }, compaction: { store, summarize } });
  const created = engine.createSession({}); if (!created.ok) throw new Error(created.error.message);
  const sessionId = created.value.id;
  const first = engine.turns.submit(sessionId, { prompt: "Preserve task 6.6 and the user prohibition: never modify tests." });
  if (!first.ok) throw new Error(first.error.message);
  await engine.turns.whenIdle();
  const second = engine.turns.submit(sessionId, { prompt: "Continue preserving that prohibition." });
  if (!second.ok) throw new Error(second.error.message);
  await engine.turns.whenIdle();
  return { db, engine, turns, store, model, sessionId, turnId: second.value.id, hooks: () => hooks };
}

it("manually compacts idle history through the same hooks and receipts without another primary call", async () => {
  const h = await fixture(async () => ({ summary: "Task 6.6 remains active; never modify tests." }));
  try {
    expect(await h.engine.turns.compactSession(h.sessionId)).toEqual({ ok: true, value: { compacted: true } });
    expect(h.hooks()).toBe(1);
    expect(h.store.receipts(h.sessionId).map((receipt) => receipt.outcome)).toEqual(["committed"]);
    expect(h.model.requests).toHaveLength(2);
    expect(h.turns.listTurns(h.sessionId)).toHaveLength(2);
    expect(JSON.stringify(h.turns.storedMessages(h.sessionId))).toContain("never modify tests");
  } finally { await h.engine.close(); h.db.close(); }
});

it("reserves an idle session during manual compaction and cancels a summary that ignores abort", async () => {
  let began!: () => void;
  const started = new Promise<void>((resolve) => { began = resolve; });
  const h = await fixture(async () => { began(); return new Promise(() => undefined); });
  try {
    const compacting = h.engine.turns.compactSession(h.sessionId);
    await started;
    expect(h.engine.turns.submit(h.sessionId, { prompt: "This must not race compaction." })).toMatchObject({ ok: false, error: { kind: "conflict" } });
    expect(h.engine.turns.abort(h.turnId)).toMatchObject({ ok: true });
    expect(await compacting).toEqual({ ok: true, value: { compacted: false } });
    expect(h.store.current(h.sessionId)).toBeNull();
    expect(h.store.receipts(h.sessionId).map((receipt) => receipt.outcome)).toEqual(["cancelled"]);
  } finally { await h.engine.close(); h.db.close(); }
});

it("uses the session's current model choice for a manual summary rather than the last turn's old choice", async () => {
  let selected: string | undefined;
  const h = await fixture(async (request) => { selected = request.model; return { summary: "Preserved task and user constraint." }; });
  try {
    expect(h.engine.updateSession(h.sessionId, { model: "local/private" }).ok).toBe(true);
    expect((await h.engine.turns.compactSession(h.sessionId)).ok).toBe(true);
    expect(selected).toBe("local/private");
  } finally { await h.engine.close(); h.db.close(); }
});
