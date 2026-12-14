import { expect, it } from "vitest";
import { call, harness, ScriptedModel, stop, text, tool, toolCalls } from "./support/scripted.ts";

it("hydrates authoritative Core IDs and removes a completed tool while its parallel sibling runs", async () => {
  let releaseFirst!: () => void, releaseSecond!: () => void;
  const first = new Promise<void>(resolve => { releaseFirst = resolve; }), second = new Promise<void>(resolve => { releaseSecond = resolve; });
  const h = harness({ model: new ScriptedModel([[call("provider-first", "first", { secret: "not board data" }), call("provider-second", "second"), toolCalls], [text("Done."), stop]]), tools: [tool({ name: "first", effect: "read-only", run: async () => { await first; return { output: "private result" }; } }), tool({ name: "second", effect: "read-only", run: async () => { await second; return { output: "private result" }; } })] });
  const seen: { id: string; name: string; status: string }[] = [];
  const unsubscribe = h.engine.events.subscribe(event => { if (event.type === "turn.tool_call") { const data = event.data as { toolCallId: string; name: string; status: string }; seen.push({ id: data.toolCallId, name: data.name, status: data.status }); } });
  try {
    const submitted = h.engine.turns.submit(h.sessionId, { prompt: "Run parallel fixture tools." }); if (!submitted.ok) throw new Error(submitted.error.message);
    await expect.poll(() => seen.filter(event => event.status === "running").length).toBe(2);
    const initial = h.engine.turns.workerTools(submitted.value.id);
    expect(initial).toMatchObject({ ok: true, value: { truncated: false, tools: [{ name: "first", status: "running" }, { name: "second", status: "running" }] } });
    if (!initial.ok) return;
    expect(initial.value.tools.map(tool => tool.id)).toEqual(seen.filter(event => event.status === "running").map(event => event.id));
    expect(JSON.stringify(initial)).not.toMatch(/not board data|private result|provider-first|provider-second/);
    releaseFirst(); await expect.poll(() => seen.some(event => event.name === "first" && event.status === "completed")).toBe(true);
    const hydrated = h.engine.turns.workerTools(submitted.value.id);
    expect(hydrated).toMatchObject({ ok: true, value: { tools: [{ name: "second", status: "running" }] } });
    expect(h.engine.turns.get(submitted.value.id)).toMatchObject({ ok: true, value: { state: "running_tools" } });
  } finally { releaseFirst(); releaseSecond(); unsubscribe(); await h.engine.close(); h.db.close(); }
});
