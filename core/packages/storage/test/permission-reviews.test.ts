import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { SessionId, TurnId } from "@mermaide/protocol";
import * as storage from "../src/index.ts";

const at = "2026-11-03T00:00:00.000Z";
const sessionId = SessionId.parse("ses_00000000000000000000000000");
const turnId = TurnId.parse("trn_00000000000000000000000000");
const otherSession = SessionId.parse("ses_00000000000000000000000001");
const otherTurn = TurnId.parse("trn_00000000000000000000000001");
const databases: storage.Db[] = [];
const dirs: string[] = [];
afterEach(() => {
  for (const db of databases.splice(0)) if (db.open) db.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function fixture(file = ":memory:") {
  const db = storage.openDatabase(file); databases.push(db); storage.migrate(db);
  for (const [session, turn] of [[sessionId, turnId], [otherSession, otherTurn]] as const) {
    db.prepare("INSERT INTO sessions (id,title,type,mode,status,created_at,updated_at) VALUES (?, 'Review', 'vibe', 'autopilot', 'idle', ?, ?)").run(session, at, at);
    db.prepare("INSERT INTO turns (id,session_id,ordinal,state,prompt,request_fingerprint,created_at,updated_at) VALUES (?, ?, 1, 'running', 'Review', 'review', ?, ?)").run(turn, session, at, at);
  }
  let position = 0;
  const input = (decision: "approve" | "deny" | "unavailable" = "deny", session = sessionId, turn = turnId) => {
    const toolCallId = `review-call-${position++}`;
    db.prepare("INSERT INTO tool_calls (id,turn_id,step,position,provider_call_id,name,args,effect,idempotency_key,status,created_at) VALUES (?, ?, 0, ?, ?, 'read', '{}', 'read', ?, 'pending', ?)").run(toolCallId, turn, position, toolCallId, toolCallId, at);
    return { sessionId: session, turnId: turn, toolCallId, decision, reason: "Bounded review reason.", model: "provider/review-model", actionHash: "a".repeat(64), policyHash: "b".repeat(64), maxDenials: 3, at };
  };
  return { db, input, store: storage.createPermissionReviewStore(db) };
}

it("accumulates denials through approvals and unavailable reviews, then latches at the threshold", () => {
  const h = fixture();
  expect(h.store.state(sessionId)).toBeUndefined();
  expect(h.store.record(h.input())).toEqual({ denials: 1, disabled: false });
  expect(h.store.record(h.input("approve"))).toEqual({ denials: 1, disabled: false });
  expect(h.store.record({ ...h.input("unavailable"), model: null })).toEqual({ denials: 1, disabled: false });
  expect(h.store.record(h.input())).toEqual({ denials: 2, disabled: false });
  expect(h.store.record(h.input())).toEqual({ denials: 3, disabled: true });
  expect(h.store.record({ ...h.input("approve"), maxDenials: 99 })).toEqual({ denials: 3, disabled: true });
  expect(h.store.record(h.input("deny", otherSession, otherTurn))).toEqual({ denials: 1, disabled: false });
});

it("stores immutable audit facts and makes exact duplicate records idempotent", () => {
  const h = fixture(); const input = h.input();
  expect(h.store.receipt(input.toolCallId)).toBeUndefined();
  h.store.record(input);
  expect(h.store.receipt(input.toolCallId)).toEqual(input);
  expect(h.store.record(input)).toEqual({ denials: 1, disabled: false });
  for (const patch of [{ actionHash: "c".repeat(64) }, { policyHash: "c".repeat(64) }, { decision: "approve" as const }, { sessionId: otherSession, turnId: otherTurn }, { reason: "Replacement" }, { model: null }, { maxDenials: 4 }, { at: "2026-11-03T01:00:00.000Z" }]) {
    expect(() => h.store.record({ ...input, ...patch })).toThrow();
  }
  expect(h.store.receipt(input.toolCallId)).toEqual(input);
  expect(h.store.state(sessionId)).toEqual({ denials: 1, disabled: false });
});

it("latches a lowered denial threshold without another model decision", () => {
  const h = fixture(); h.store.record(h.input());
  expect(h.store.record({ ...h.input("unavailable"), model: null, maxDenials: 1 })).toEqual({ denials: 1, disabled: true });
  expect(h.store.record({ ...h.input("approve"), maxDenials: 99 })).toEqual({ denials: 1, disabled: true });
});

it("rejects existing but mismatched session, turn and tool-call owners without recording state", () => {
  const h = fixture(); const input = h.input();
  for (const patch of [{ sessionId: otherSession }, { turnId: otherTurn }, { sessionId: otherSession, turnId: otherTurn }, { toolCallId: "missing" }]) {
    expect(() => h.store.record({ ...input, ...patch })).toThrow();
  }
  expect(h.store.state(sessionId)).toBeUndefined();
  expect(h.store.state(otherSession)).toBeUndefined();
  expect(h.store.receipt(input.toolCallId)).toBeUndefined();
});

it("rolls back receipts and counters on database failure and outer transaction rollback", () => {
  const h = fixture(); const first = h.input(); h.store.record(first);
  const next = h.input();
  h.db.exec("CREATE TRIGGER reject_review_state BEFORE UPDATE ON permission_review_state BEGIN SELECT RAISE(ABORT, 'state failure'); END");
  expect(() => h.store.record(next)).toThrow("state failure");
  expect(h.store.receipt(next.toolCallId)).toBeUndefined();
  expect(h.store.state(sessionId)).toEqual({ denials: 1, disabled: false });
  h.db.exec("DROP TRIGGER reject_review_state");
  expect(() => h.db.transaction(() => { h.store.record(next); throw new Error("outer rollback"); })()).toThrow("outer rollback");
  expect(h.store.receipt(next.toolCallId)).toBeUndefined();
  expect(h.store.state(sessionId)).toEqual({ denials: 1, disabled: false });
  expect(h.store.record(next)).toEqual({ denials: 2, disabled: false });
});

it("keeps the disabled latch and audit receipt after closing and reopening the database", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "mermaide-permission-review-")); dirs.push(dir);
  const file = path.join(dir, "core.db"); const h = fixture(file);
  const input = { ...h.input(), maxDenials: 1 }; h.store.record(input); h.db.close();
  const reopened = storage.openDatabase(file); databases.push(reopened); storage.migrate(reopened);
  const store = storage.createPermissionReviewStore(reopened);
  expect(store.state(sessionId)).toEqual({ denials: 1, disabled: true });
  expect(store.receipt(input.toolCallId)).toEqual(input);
  expect(store.record({ ...input })).toEqual({ denials: 1, disabled: true });
});

it("cleans review receipts and state when their owning session is deleted", () => {
  const h = fixture(); const input = h.input(); h.store.record(input);
  h.db.prepare("DELETE FROM tool_calls WHERE turn_id = ?").run(turnId);
  h.db.prepare("DELETE FROM turns WHERE id = ?").run(turnId);
  h.db.prepare("DELETE FROM sessions WHERE id = ?").run(sessionId);
  expect(h.store.state(sessionId)).toBeUndefined();
  expect(h.store.receipt(input.toolCallId)).toBeUndefined();
});

it("rejects malformed, unbounded or invalid review facts before writing either table", () => {
  const h = fixture(); const input = h.input();
  for (const patch of [{ reason: "" }, { reason: "x".repeat(1025) }, { model: "" }, { model: "x".repeat(513) }, { actionHash: "invalid" }, { policyHash: "A".repeat(64) }, { maxDenials: 0 }, { maxDenials: -1 }, { maxDenials: 1.5 }, { maxDenials: NaN }, { at: "not-a-date" }, { decision: "unknown" }, { toolCallId: "" }]) {
    expect(() => h.store.record({ ...input, ...patch } as typeof input)).toThrow();
  }
  expect(h.store.state(sessionId)).toBeUndefined();
  expect(h.store.receipt(input.toolCallId)).toBeUndefined();
});
