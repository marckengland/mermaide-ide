import { afterEach, expect, it } from "vitest";
import { SessionId, TurnId, type Attention } from "@mermaide/protocol";
import type { BudgetPause } from "../src/budget-admission.ts";
import { budgetAttention } from "../src/budget-attention.ts";
import { harness, ScriptedModel, type Harness } from "../../engine/test/support/scripted.ts";

const fixtures: Harness[] = [];

it("discloses every applicable limit and revision before one answer can override them", async () => {
  const h = setup();
  const context = pauseContext(h.sessionId);
  const monthly = { ...context.limit, id: "shared-month", scope: "month" as const, limitUsd: 0.5, revision: 4, period: "2026-11", spentUsd: 0.5, reservedUsd: 0.2, unresolvedCalls: 1 };
  const session = { ...context.limit, id: "own-session", scope: "session" as const, scopeRef: h.sessionId, workspaceHash: "workspace", revision: 2 };
  const limits = [session, monthly];
  const result = budgetAttention({ engine: () => h.engine })({ ...context, limit: session, limits }, new AbortController().signal);
  const card = pending(h);
  expect(card.detail).toMatchObject({ limits });
  await h.engine.turns.answerAttention(card.id, { optionId: "allow_once" });
  expect(await result).toEqual({ option: "allow_once" });
});
afterEach(async () => { for (const h of fixtures.splice(0)) { await h.engine.close(); h.db.close(); } });
function setup() {
  const h = harness({ model: new ScriptedModel([]) });
  fixtures.push(h);
  return h;
}
function pauseContext(sessionId: SessionId): BudgetPause {
  const limit = { id: "budget-daily", scope: "day" as const, scopeRef: null, workspaceHash: null, timezone: "UTC", limitUsd: 1, revision: 1, enabled: true, period: "2026-11-03", spentUsd: 0.8, reservedUsd: 0.1, unresolvedCalls: 0, breaches: 0 };
  return { request: { sessionId, turnId: TurnId.parse("trn_00000000000000000000000001"), step: 1, messages: [], tools: [] }, model: "fake/model", limit, limits: [limit], projectedUsd: null, reservedUsd: null, reason: "Price is unknown." };
}
function pending(h: Harness): Attention {
  const cards = h.engine.turns.listAttention({});
  if (!cards.ok || !cards.value[0]) throw new Error("Expected pending budget card");
  return cards.value[0];
}

it("shows unknown charges honestly and requires a valid explicit raised limit", async () => {
  const h = setup();
  const result = budgetAttention({ engine: () => h.engine })(pauseContext(h.sessionId), new AbortController().signal);
  const card = pending(h);
  expect(card).toMatchObject({ kind: "budget", allowText: true, detail: { projectedUsd: null, reservationUsd: null, unresolvedCalls: 0 } });
  expect(await h.engine.turns.answerAttention(card.id, { optionId: "raise" })).toMatchObject({ ok: false });
  expect(await h.engine.turns.answerAttention(card.id, { optionId: "raise", text: "not a limit" })).toMatchObject({ ok: false });
  expect(h.engine.turns.getAttention(card.id)).toMatchObject({ ok: true, value: { status: "pending" } });
  expect(await h.engine.turns.answerAttention(card.id, { optionId: "raise", text: "2.50" })).toMatchObject({ ok: true });
  expect(await result).toEqual({ option: "raise", limitUsd: 2.5 });
});

it("withdraws the waiting card on cancellation without approving work", async () => {
  const h = setup(), controller = new AbortController();
  const result = budgetAttention({ engine: () => h.engine })(pauseContext(h.sessionId), controller.signal);
  const card = pending(h);
  controller.abort();
  expect(await result).toEqual({ option: "stop" });
  expect(h.engine.turns.getAttention(card.id)).toMatchObject({ ok: true, value: { status: "cancelled" } });
});

it("uses a metadata-only decision session for auxiliary calls without an owning session", async () => {
  const h = setup();
  const context = pauseContext(SessionId.parse("ses_00000000000000000000000099"));
  const result = budgetAttention({ engine: () => h.engine })(context, new AbortController().signal);
  const card = pending(h);
  expect(card.sessionId).not.toBe(context.request.sessionId);
  expect(h.engine.listMessages(card.sessionId)).toMatchObject({ ok: true, value: [] });
  await h.engine.turns.answerAttention(card.id, { optionId: "stop" });
  expect(await result).toEqual({ option: "stop" });
});
