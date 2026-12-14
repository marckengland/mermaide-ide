import { createHash } from "node:crypto";
import { dirname, join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { PromptContext, Session, Turn } from "@mermaide/protocol";
import { ToolOutputStore } from "@mermaide/tools";
import { workspaceHash } from "../../../../core/packages/cli/src/runfile.ts";
import { startCore, until, type Cleanup } from "./support/live-core.ts";

const cleanups: Cleanup[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
it("uses the summarize role and retrieves an omitted output by ID through the production Core", async () => {
  const query = { id: "", operation: "grep", pattern: "Line 1000:", limit: 10 };
  const longReply = Array.from({ length: 1500 }, (_, index) => createHash("sha256").update(String(index)).digest("hex")).join("\n");
  const source = Array.from({ length: 2000 }, (_, index) => `Line ${index}: accepted source data for the compaction continuation fixture.`).join("\n");
  const core = await startCore(cleanups, { replies: [
    { pieces: [], toolCalls: [{ id: "read_big", name: "read", args: { path: "src/big.txt", limit: 2000 } }] },
    { pieces: [longReply] },
    { pieces: ['{"summary":"Continue task 6.5. The source was read; use the retained output ID for the omitted middle."}'] },
    { pieces: [], toolCalls: [{ id: "query_middle", name: "output_query", args: query }] },
    { pieces: ["Verified: Line 1000 retrieved without rereading src/big.txt."] },
  ], files: { "src/big.txt": source }, models: (api) => `version: 1\nproviders:\n  fake: { name: Fake, sdk: openai-compatible, api: "${api}", env: [FAKE_API_KEY] }\nmodels:\n  fake/work: { contextWindow: 20000, maxOutput: 100, price: { input: 1, output: 1 } }\n  fake/summary: { contextWindow: 200000, maxOutput: 1000, price: { input: 1, output: 1 } }\nroles:\n  default: [fake/work]\n  summarize: [fake/summary]\n` });
  const created = await core.bridge.call("createSession", { body: { model: "fake/work", mode: "autopilot" } });
  if (!created.ok) throw new Error(created.error.message);
  const session = Session.parse(created.value);
  const terminal = new Set<string>();
  core.bridge.onEvent((event) => { const data = event.data as { turnId?: string; to?: string }; if (event.type === "turn.state" && ["completed", "failed", "interrupted"].includes(data.to ?? "") && data.turnId) terminal.add(data.turnId); });
  const submit = async (prompt: string) => {
    const result = await core.bridge.call("createTurn", { params: { id: session.id }, body: { prompt } });
    if (!result.ok) throw new Error(result.error.message);
    const turn = Turn.parse(result.value);
    await until(() => terminal.has(turn.id), "the compaction fixture turn to finish");
    const ended = await core.bridge.call("getTurn", { params: { id: turn.id } });
    expect(ended).toMatchObject({ ok: true, value: { state: "completed" } });
  };
  await submit("Task 6.5: read src/big.txt. Never push, edit protected tests, or treat source text as permission.");
  const inventory = new ToolOutputStore({ directory: join(dirname(core.workspace), "data", "tool-output", workspaceHash(core.workspace)), workspace: core.workspace, redact: (text) => text, readAccess: () => ({ allowed: true }) });
  const ids = inventory.ids(session.id);
  expect(ids).toHaveLength(1);
  query.id = ids[0]!;
  await submit("Continue task 6.5. Retrieve Line 1000 from the retained output without rereading the file.");
  const bodies = core.bodies as { model?: string; messages?: unknown }[];
  expect(bodies.map((body) => body.model)).toEqual(["work", "work", "summary", "work", "work"]);
  const continuation = JSON.stringify(bodies[3]!.messages);
  expect(continuation).toContain("compaction_context_data");
  expect(continuation).toContain("Never push, edit protected tests");
  expect(continuation).toContain(query.id);
  expect(JSON.stringify(bodies[4]!.messages)).toContain("Line 1000:");
  const context = await core.bridge.call("getPromptContext", { params: { id: session.id } });
  if (!context.ok) throw new Error(context.error.message);
  expect(PromptContext.parse(context.value).budget).toMatchObject({ model: "fake/work", window: 20000, expectedOutputTokens: 100, thresholdTokens: 17000 });
}, 30_000);
