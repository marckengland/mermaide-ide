import { expect, it } from "vitest";
import { SessionId, TurnId, type EventEnvelope } from "@mermaide/protocol";
import { SessionNotifications } from "../src/notifications/controller.ts";

const sessionId = SessionId.parse("ses_00000000000000000000000001"), turnId = TurnId.parse("trn_00000000000000000000000001");
function fixture() {
  let focused = false, enabled = true, clicked = false, seq = 0;
  const shown: unknown[] = [], opened: string[] = [], editor: unknown[] = [];
  const controller = new SessionNotifications({ now: () => Date.parse("2026-11-03T00:00:00.000Z"), focused: () => focused, enabled: () => enabled, native: async (notice) => { shown.push(notice); return clicked; }, information: async (kind) => { editor.push(kind); return false; }, open: async (session) => { opened.push(session); } });
  const event = (type: string, data: unknown, at = "2026-11-03T00:00:01.000Z"): EventEnvelope => ({ seq: ++seq, schemaVersion: 1, type, at, data });
  const state = (to: string, extra = {}) => event("turn.state", { sessionId, turnId, from: "calling_model", to, ...extra });
  const start = () => controller.handle(state("calling_model"));
  return { controller, shown, opened, editor, event, state, start, focus: (value: boolean) => { focused = value; }, enable: (value: boolean) => { enabled = value; }, click: () => { clicked = true; } };
}
it("notifies once on a live background completion without exposing source text", async () => {
  const h = fixture(); h.start(); h.click(); const completed = h.state("completed", { reason: "private prompt and credential" });
  h.controller.handle(completed); h.controller.handle(completed); await h.controller.idle();
  expect(h.shown).toEqual([{ kind: "complete", key: `turn:${turnId}` }]); expect(h.editor).toEqual(["complete"]); expect(h.opened).toEqual([sessionId]);
  expect(JSON.stringify(h.shown)).not.toContain("private");
});
it.each(["focused", "disabled", "focus-before-delivery", "disabled-before-delivery"])("suppresses %s notifications", async (mode) => {
  const h = fixture(); h.start(); if (mode === "focused") h.focus(true); if (mode === "disabled") h.enable(false);
  h.controller.handle(h.state("completed")); if (mode === "focus-before-delivery") h.focus(true); if (mode === "disabled-before-delivery") h.enable(false);
  await h.controller.idle(); expect(h.shown).toEqual([]); expect(h.editor).toEqual([]);
});
it("does not notify historical completion, replay, malformed events or idle session status", async () => {
  const h = fixture(); h.controller.handle({ ...h.state("completed"), at: "2026-11-02T00:00:00.000Z" }); h.controller.handle(h.event("session.status", { sessionId, status: "idle" }));
  h.controller.handle(h.event("turn.state", { sessionId, turnId, to: "completed" }, "2026-11-02T00:00:00.000Z"));
  h.start(); h.controller.reset(); h.controller.handle({ ...h.state("completed"), at: "2026-11-02T00:00:00.000Z" }); await h.controller.idle(); expect(h.shown).toEqual([]);
});
it("notifies verified goal completion rather than each intermediate turn", async () => {
  const h = fixture(), goal = { sessionId, turnId, objective: "private goal", status: "running", turns: 1, reason: "private reason" };
  h.controller.handle(h.event("session.goal", goal)); h.start(); h.controller.handle(h.state("completed")); await h.controller.idle(); expect(h.shown).toEqual([]);
  h.controller.handle(h.event("session.goal", { ...goal, status: "met" })); h.controller.handle(h.event("session.goal", { ...goal, status: "met" })); await h.controller.idle();
  expect(h.shown).toEqual([{ kind: "complete", key: `goal:${sessionId}:${turnId}:met` }]);
});
it("drops queued notifications on reset/disposal and handles unavailable native support", async () => {
  const h = fixture(); h.start(); h.controller.handle(h.state("completed")); h.controller.dispose(); await h.controller.idle(); expect(h.shown).toEqual([]);
});

it("ignores an answered card before delivery and deduplicates repeated pending updates", async () => {
  const h = fixture();
  const card = { id: "att_00000000000000000000000000000001", sessionId, turnId, kind: "question", status: "pending", summary: "private question", options: [], allowText: true, answer: null, createdAt: "2026-11-03T00:00:01.000Z", resolvedAt: null, detail: { toolCallId: "fixture-call", question: "private content" } };
  h.controller.handle(h.event("mermaide.attention", { attention: card }));
  h.controller.handle(h.event("mermaide.attention", { attention: { ...card, status: "answered", answer: { optionId: null, text: "Handled" }, resolvedAt: "2026-11-03T00:00:02.000Z" } }));
  await h.controller.idle(); expect(h.shown).toEqual([]);
  const next = { ...card, id: "att_00000000000000000000000000000002" };
  h.controller.handle(h.event("mermaide.attention", { attention: next }));
  h.controller.handle(h.event("mermaide.attention", { attention: next }));
  await h.controller.idle();
  expect(h.shown).toEqual([{ kind: "attention", key: "attention:att_00000000000000000000000000000002" }]);
  expect(JSON.stringify(h.shown)).not.toContain("private");
});

it("keeps simultaneous session completions independent and contains notification failures", async () => {
  const h = fixture(), other = SessionId.parse("ses_00000000000000000000000002"), another = TurnId.parse("trn_00000000000000000000000002");
  h.start(); h.controller.handle(h.state("calling_model", { sessionId: other, turnId: another }));
  h.controller.handle(h.state("completed")); h.controller.handle(h.state("completed", { sessionId: other, turnId: another }));
  await h.controller.idle(); expect(h.shown).toHaveLength(2);
  const failing = new SessionNotifications({ now: () => 0, focused: () => false, enabled: () => true, native: async () => { throw new Error("unsupported"); }, information: async () => false, open: async () => { throw new Error("unavailable"); } });
  failing.handle(h.state("calling_model")); failing.handle(h.state("completed")); await failing.idle();
});

it("checks the current runtime goal after attaching midway through a goal turn", async () => {
  const shown: unknown[] = [];
  const h = fixture();
  const controller = new SessionNotifications({
    now: () => 0, focused: () => false, enabled: () => true,
    native: async (value) => { shown.push(value); return false; }, information: async () => false, open: async () => undefined,
    goalStatus: async () => ({ sessionId, turnId, status: "evaluating", objective: "Continue safely", reason: "Checking", turns: 1 }),
  });
  controller.handle(h.state("calling_model")); controller.handle(h.state("completed")); await controller.idle();
  expect(shown).toEqual([]);
});

it.each(["superseded", "ended"])("cancels %s goal notices before queued delivery", async (mode) => {
  const h = fixture(), goal = { sessionId, turnId, objective: "User objective", status: "blocked", turns: 1, reason: "Needs a decision" };
  h.controller.handle(h.event("session.goal", goal));
  if (mode === "superseded") h.controller.handle(h.event("session.goal", { ...goal, status: "running", turnId: "trn_00000000000000000000000002" }));
  else h.controller.handle(h.event("session.ended", { sessionId }));
  await h.controller.idle(); expect(h.shown).toEqual([]); expect(h.editor).toEqual([]);
});
it("cancels an ordinary completion queued before session end", async () => {
  const h = fixture(); h.start(); h.controller.handle(h.state("completed")); h.controller.handle(h.event("session.ended", { sessionId }));
  await h.controller.idle(); expect(h.shown).toEqual([]);
});

it("notifies a current ordinary completion even if attachment missed its start event", async () => {
  const h = fixture(); h.controller.handle(h.state("completed")); await h.controller.idle();
  expect(h.shown).toEqual([{ kind: "complete", key: `turn:${turnId}` }]);
});
