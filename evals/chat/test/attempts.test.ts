import { expect, it } from "vitest";
import { ProviderFailure, type ModelClient } from "@mermaide/engine";
import { call, harness, maxTokens, ScriptedModel, stop, text, tool, toolCalls, type Harness } from "../../../core/packages/engine/test/support/scripted.ts";
import { liveCaseClient } from "../attempts.ts";

async function run(client: ModelClient, echoFails = false) {
  let h: Harness, dispatched = 0;
  const wrapped = liveCaseClient({ client, toolCase: true, beforeDispatch: () => { dispatched++; }, completedEcho: (request, id) => h.store.toolCallsForTurn(request.turnId).some(row => row.providerCallId === id && row.name === "echo" && row.status === "completed" && !row.isError) });
  h = harness({ model: wrapped, tools: [tool({ name: "echo", effect: "read-only", run: async () => { if (echoFails) throw new Error("Fixture tool failure"); return { output: "ping" }; } })] });
  try {
    const submitted = h.engine.turns.submit(h.sessionId, { prompt: 'Call echo with text "ping".' });
    expect(submitted.ok).toBe(true); await h.engine.turns.whenIdle();
    return { dispatched, tools: submitted.ok ? h.store.toolCallsForTurn(submitted.value.id) : [] };
  } finally { await h.engine.close(); h.db.close(); }
}
it("does not spend the tool continuation on Core's automatic retry after provider failure", async () => {
  const client: ModelClient = { async *stream() { throw new ProviderFailure({ class: "server", retryable: true, message: "Synthetic server failure" }); } };
  expect((await run(client)).dispatched).toBe(1);
});
it("allows the second dispatch only after a successful echo receipt", async () => {
  const model = new ScriptedModel([[call("echo-one", "echo", { text: "ping" }), toolCalls], [text("ping"), stop]]);
  const result = await run(model);
  expect(result.dispatched).toBe(2); expect(result.tools).toHaveLength(1); expect(result.tools[0]?.status).toBe("completed");
});
it("does not continue after a failed tool receipt or an unrelated tool call", async () => {
  expect((await run(new ScriptedModel([[call("echo-one", "echo", { text: "ping" }), toolCalls], [text("ping"), stop]]), true)).dispatched).toBe(1);
  expect((await run(new ScriptedModel([[call("other-one", "other", {}), toolCalls], [text("ping"), stop]]))).dispatched).toBe(1);
});
it("does not retry an error event or continue a truncated or unfinished tool stream", async () => {
  for (const events of [[{ type: "error" as const, error: { class: "server" as const, retryable: true, message: "Synthetic error" } }], [call("echo-one", "echo", { text: "ping" }), maxTokens], [call("echo-one", "echo", { text: "ping" })]]) {
    const result = await run(new ScriptedModel([events, [text("ping"), stop]]));
    expect(result.dispatched).toBe(1);
  }
});
