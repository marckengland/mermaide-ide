import { afterEach, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { Attention, Session, SessionId, TurnId, type TurnChanges } from "@mermaide/protocol";
import { createCompanionReader, createSessionStore, migrate, openDatabase } from "@mermaide/storage";
import { createCompanionActions, type CompanionRuntime } from "../src/companion-actions.ts";

const databases: ReturnType<typeof openDatabase>[] = [];
afterEach(() => { for (const db of databases.splice(0)) db.close(); });
const sessionId = SessionId.parse("ses_00000000000000000000000001"), turnId = TurnId.parse("trn_00000000000000000000000001"), at = "2026-11-04T00:00:00.000Z";
function fixture() {
  const db = openDatabase(":memory:"); databases.push(db); migrate(db);
  createSessionStore(db).insert(Session.parse({ id: sessionId, title: "Private session", titleSource: "user", type: "vibe", mode: "autopilot", status: "idle", pinned: false, model: null, effort: null, agent: "build", createdAt: at, updatedAt: at }));
  const state = { trusted: false, submitted: [] as { sessionId: SessionId; text: string; operationKey: string }[], answered: 0, ended: 0, attached: [] as string[], review: undefined as TurnChanges | undefined,
    attention: Attention.parse({ id: "att_" + "a".repeat(32), sessionId, turnId: null, status: "pending", summary: "Which file?", options: [], allowText: true, answer: null, createdAt: at, resolvedAt: null, kind: "question", detail: { toolCallId: "question-call", question: "Which file?" } }) };
  const runtime: CompanionRuntime = {
    submit: async (id, text, operationKey) => { state.submitted.push({ sessionId: id, text, operationKey }); return turnId; },
    end: async () => { state.ended++; },
    attention: async () => [state.attention], review: async () => state.review,
    answer: async (_id, answer) => { state.answered++; state.attention = Attention.parse({ ...state.attention, status: "answered", answer, resolvedAt: at }); },
  };
  const actions = createCompanionActions({ routeId: "d".repeat(64), reader: createCompanionReader(db), runtime, trusted: () => state.trusted, desktopHandoff: id => { state.attached.push(id); } });
  return { actions, state, runtime };
}

it("requires the IDE when a review omits checkpoint contents, including an omission after preview", async () => {
  const { actions, state } = fixture(); state.trusted = true;
  state.attention = Attention.parse({ ...state.attention, kind: "review", turnId, detail: { files: ["src/main.ts", "large.bin"] }, options: [{ id: "accept", label: "Accept" }], allowText: false });
  state.review = { sessionId, turnId, ordinal: 1, prompt: "change", state: "completed", checkpoint: true, pending: 1, skipped: [], files: [{ path: "src/main.ts", status: "modified", binary: false, additions: 1, deletions: 1, hunks: [{ id: "h_" + "b".repeat(20), whole: false, oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: ["-old", "+new"] }] }] };
  const complete = await actions.dispatch({ id: "request_before_skip", type: "read_session", sessionId });
  if (complete.type !== "session" || !complete.data.attention[0]?.reviewable) throw new Error("Expected complete fixture preview");
  state.review.skipped = ["large.bin"];
  const incomplete = await actions.dispatch({ id: "request_after_skip", type: "read_session", sessionId });
  expect(incomplete).toMatchObject({ type: "session", data: { attention: [{ reviewable: false, reason: "unsupported" }] } });
  expect(await actions.dispatch({ id: "request_answer_skip", type: "answer_attention", sessionId, attentionId: state.attention.id, reviewDigest: complete.data.attention[0].reviewDigest, answer: { optionId: "accept", text: null } })).toMatchObject({ type: "error" });
  expect(state.answered).toBe(0);
});

it("keeps session data and mutations unavailable until pairing is confirmed", async () => {
  const { actions, state } = fixture();
  expect(await actions.dispatch({ id: "request_0001", type: "list_sessions" })).toEqual({ type: "error", id: "request_0001", code: "not_paired" });
  expect(await actions.dispatch({ id: "request_0002", type: "submit_reply", sessionId, text: "hello" })).toEqual({ type: "error", id: "request_0002", code: "not_paired" });
  expect(state.submitted).toHaveLength(0);
  state.trusted = true;
  expect(await actions.dispatch({ id: "request_0003", type: "list_sessions" })).toMatchObject({ type: "sessions", data: { sessions: [{ id: sessionId, title: "Private session" }] } });
});

it("rejects foreign sessions and binds duplicate reply requests to one durable operation key", async () => {
  const { actions, state } = fixture(); state.trusted = true;
  expect(await actions.dispatch({ id: "request_0001", type: "submit_reply", sessionId: "ses_00000000000000000000000002", text: "foreign" })).toMatchObject({ type: "error", code: "not_found" });
  expect(state.submitted).toHaveLength(0);
  const request = { id: "request_0002", type: "submit_reply", sessionId, text: "hello" };
  await actions.dispatch(request); await actions.dispatch(request);
  expect(state.submitted).toHaveLength(2);
  expect(state.submitted[0]!.operationKey).toMatch(/^companion-[a-f0-9]{64}$/);
  expect(state.submitted[1]!.operationKey).toBe(state.submitted[0]!.operationKey);
  expect(state.submitted[0]!.sessionId).toBe(sessionId);
});

it("rejects changed attention and rechecks trust immediately before answering", async () => {
  const { actions, state, runtime } = fixture(); state.trusted = true;
  const snapshot = await actions.dispatch({ id: "request_0001", type: "read_session", sessionId });
  if (snapshot.type !== "session" || !snapshot.data.attention[0]?.reviewable) throw new Error("No complete preview");
  const request = { id: "request_0002", type: "answer_attention", sessionId, attentionId: state.attention.id, reviewDigest: snapshot.data.attention[0].reviewDigest, answer: { optionId: null, text: "src/main.ts" } };
  state.attention = Attention.parse({ ...state.attention, detail: { toolCallId: "question-call", question: "A different question" } });
  expect(await actions.dispatch(request)).toMatchObject({ type: "error", code: "stale" }); expect(state.answered).toBe(0);
  runtime.attention = async () => { state.trusted = false; return [state.attention]; };
  expect(await actions.dispatch(request)).toMatchObject({ type: "error", code: "not_paired" }); expect(state.answered).toBe(0);
});

it("answers a fully displayed current card once and refuses oversized review context", async () => {
  const { actions, state } = fixture(); state.trusted = true;
  const snapshot = await actions.dispatch({ id: "request_0001", type: "read_session", sessionId });
  if (snapshot.type !== "session" || !snapshot.data.attention[0]?.reviewable) throw new Error("No complete preview");
  const request = { id: "request_0002", type: "answer_attention", sessionId, attentionId: state.attention.id, reviewDigest: snapshot.data.attention[0].reviewDigest, answer: { optionId: null, text: "src/main.ts" } };
  expect(await actions.dispatch(request)).toMatchObject({ type: "accepted", sessionId }); expect(state.answered).toBe(1);
  expect(await actions.dispatch(request)).toMatchObject({ type: "error", code: "stale" }); expect(state.answered).toBe(1);
  state.attention = Attention.parse({ ...state.attention, status: "pending", answer: null, resolvedAt: null, detail: { toolCallId: "question-call", question: "x".repeat(20000) } });
  const large = await actions.dispatch({ id: "request_0003", type: "read_session", sessionId });
  expect(large).toMatchObject({ type: "session", data: { attention: [{ reviewable: false, reason: "too_large" }] } });
  const oversizedDigest = createHash("sha256").update(JSON.stringify({ card: state.attention, changes: null })).digest("hex");
  expect(await actions.dispatch({ ...request, id: "request_0004", reviewDigest: oversizedDigest })).toMatchObject({ type: "error", code: "unavailable" });
  expect(state.answered).toBe(1);
});

it("attaches the existing desktop session and uses the explicit End Session operation", async () => {
  const { actions, state } = fixture(); state.trusted = true;
  expect(await actions.dispatch({ id: "request_0001", type: "attach", sessionId, target: "desktop" })).toMatchObject({ type: "accepted", sessionId });
  expect(state.attached).toEqual([sessionId]); expect(state.submitted).toHaveLength(0);
  await actions.dispatch({ id: "request_0002", type: "stop", sessionId }); expect(state.ended).toBe(1);
  expect(await actions.dispatch({ id: "request_0003", type: "http", path: "/mermaide/v1/permissions" })).toMatchObject({ type: "error", code: "invalid" });
});

it("includes actual review hunks and rejects answers after those hunks change", async () => {
  const { actions, state } = fixture(); state.trusted = true;
  state.attention = Attention.parse({ ...state.attention, kind: "review", turnId, detail: { files: ["src/main.ts"] }, options: [{ id: "accept", label: "Accept" }], allowText: false });
  state.review = { sessionId, turnId, ordinal: 1, prompt: "change", state: "completed", checkpoint: true, pending: 1, skipped: [], files: [{ path: "src/main.ts", status: "modified", binary: false, additions: 1, deletions: 1, hunks: [{ id: "h_" + "a".repeat(20), whole: false, oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: ["-old", "+new"] }] }] };
  const snapshot = await actions.dispatch({ id: "request_0001", type: "read_session", sessionId });
  if (snapshot.type !== "session" || !snapshot.data.attention[0]?.reviewable) throw new Error("No complete review preview");
  expect(snapshot.data.attention[0].changes?.files[0]?.hunks[0]?.lines).toEqual(["-old", "+new"]);
  state.review.files[0]!.hunks[0]!.lines[1] = "+changed after preview";
  expect(await actions.dispatch({ id: "request_0002", type: "answer_attention", sessionId, attentionId: state.attention.id, reviewDigest: snapshot.data.attention[0].reviewDigest, answer: { optionId: "accept", text: null } })).toMatchObject({ type: "error", code: "stale" });
  expect(state.answered).toBe(0);
});
