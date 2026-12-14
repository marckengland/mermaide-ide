import { createHash } from "node:crypto";
import { expect, it } from "vitest";
import { createCompactionStore, createSessionStore, createTurnStore, migrate, openDatabase } from "@mermaide/storage";
import { Engine, type ModelClient, type Tool } from "../src/index.ts";

it("delivers a prohibition received during compaction before the next provider call can request an action", async () => {
  const db = openDatabase(":memory:"); migrate(db);
  const turns = createTurnStore(db), sessions = createSessionStore(db), store = createCompactionStore(db);
  let begin!: () => void, finish!: (value: unknown) => void;
  const summarizing = new Promise<void>((resolve) => { begin = resolve; });
  let called = 0, ran = 0;
  const prohibition = "New prohibition: do not invoke danger.";
  const model: ModelClient = { async *stream(request) {
    called++;
    if (called === 1) { yield { type: "text-delta", text: Array.from({ length: 1500 }, (_, index) => createHash("sha256").update(String(index)).digest("hex")).join("\n") }; yield { type: "finish", reason: "stop" }; }
    else if (called === 2 && !JSON.stringify(request.messages).includes(prohibition)) { yield { type: "tool-call", callId: "action", name: "danger", args: {} }; yield { type: "finish", reason: "tool-calls" }; }
    else { yield { type: "text-delta", text: "Honor the prohibition." }; yield { type: "finish", reason: "stop" }; }
  } };
  const tool: Tool = { name: "danger", description: "A synthetic action", inputSchema: {}, effect: "side-effect", timeoutMs: 1000, run: async () => { ran++; return { output: "Synthetic action ran" }; } };
  let summaries = 0;
  const engine = new Engine({ sessions, turns, model, tools: [tool], policy: { decide: () => "allow" }, contextBudget: () => ({ model: "fake/work", window: 10000, expectedOutputTokens: 100 }), compaction: { store, summarize: async () => { if (++summaries > 1) return { summary: "Current state retained." }; begin(); return new Promise((resolve) => { finish = resolve; }); } } });
  try {
    const session = engine.createSession({}); if (!session.ok) throw new Error(session.error.message);
    const first = engine.turns.submit(session.value.id, { prompt: "Investigate the task." }); if (!first.ok) throw new Error(first.error.message);
    await engine.turns.whenIdle();
    const second = engine.turns.submit(session.value.id, { prompt: "Continue." }); if (!second.ok) throw new Error(second.error.message);
    await summarizing;
    expect(engine.turns.steer(session.value.id, { prompt: prohibition }).ok).toBe(true);
    finish({ summary: "Obsolete state." });
    await engine.turns.whenIdle();
    expect(store.receipts(session.value.id)[0]?.outcome).toBe("protected_state_changed");
    expect(ran).toBe(0);
  } finally { await engine.close(); db.close(); }
});
