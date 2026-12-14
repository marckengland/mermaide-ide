import { AttentionEvent, BudgetReport, Session, Turn, type Attention } from "@mermaide/protocol";
import { afterEach, expect, it } from "vitest";
import { startCore, until, type Cleanup } from "./support/live-core.ts";

const cleanups: Cleanup[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

it("holds a real Core request before sending, warns, and settles one user-authorized call", async () => {
  const core = await startCore(cleanups, {
    replies: [{ pieces: ["budgeted reply"], pauseMs: 1 }],
    models: api => `version: 1
providers:
  fake: { sdk: openai-compatible, api: "${api}", env: [FAKE_API_KEY] }
models:
  fake/model: { contextWindow: 200000, maxOutput: 100, price: { input: 1, output: 2 } }
roles:
  default: [fake/model]
`,
  });
  let card: Attention | undefined, warnings = 0;
  core.bridge.onEvent(event => {
    if (event.type === "budget.warning") warnings++;
    if (event.type === "mermaide.attention") {
      const parsed = AttentionEvent.safeParse(event.data);
      if (parsed.success && parsed.data.attention.kind === "budget" && parsed.data.attention.status === "pending") card = parsed.data.attention;
    }
  });
  const limit = await core.bridge.call("putBudget", { body: { scope: "day", timezone: "UTC", limitUsd: 0.000001 } });
  expect(limit.ok).toBe(true);
  const created = await core.bridge.call("createSession", { body: { title: "Budget runtime", mode: "autopilot" } });
  if (!created.ok) throw new Error(created.error.message);
  const session = Session.parse(created.value);
  const started = await core.bridge.call("createTurn", { params: { id: session.id }, body: { prompt: "Reply briefly." } });
  if (!started.ok) throw new Error(started.error.message);
  const turn = Turn.parse(started.value);
  await until(() => card !== undefined, "a budget attention card");
  expect(core.bodies).toHaveLength(0);
  expect(warnings).toBe(1);
  expect(card).toMatchObject({ sessionId: session.id, turnId: turn.id, kind: "budget" });
  const answered = await core.bridge.call("answerAttention", { params: { id: card!.id }, body: { optionId: "allow_once" } });
  expect(answered.ok).toBe(true);
  let completed = false;
  await until(() => {
    void core.bridge.call("getTurn", { params: { id: turn.id } }).then(result => { if (result.ok) completed = Turn.parse(result.value).state === "completed"; });
    return completed;
  }, "the budgeted turn to finish");
  expect(core.bodies).toHaveLength(1);
  const report = await core.bridge.call("getBudgets", {});
  if (!report.ok) throw new Error(report.error.message);
  expect(BudgetReport.parse(report.value).limits[0]).toMatchObject({ limitUsd: 0.000001, spentUsd: 0.000026, reservedUsd: 0, unresolvedCalls: 0 });
}, 30_000);
