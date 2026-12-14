import { afterEach, expect, it } from "vitest";
import { SessionId, TurnId, type CompactionCandidate, type CompactionProtectedState, type HistoryMessage } from "@mermaide/protocol";
import * as storage from "../src/index.ts";

const sessionId = SessionId.parse("ses_00000000000000000000000000");
const turnId = TurnId.parse("trn_00000000000000000000000000");
const at = "2026-11-02T00:00:00.000Z";
const databases: storage.Db[] = [];
afterEach(() => { for (const db of databases.splice(0)) db.close(); });
it("rejects a rewind race and cannot revive a superseded summary after undo", () => {
  const h = fixture();
  expect(h.commit().outcome).toBe("committed");
  const nextTurn = TurnId.parse("trn_00000000000000000000000001");
  h.db.prepare("INSERT INTO turns (id,session_id,ordinal,state,prompt,request_fingerprint,created_at,updated_at) VALUES (?, ?, 2, 'completed', 'Continue', 'next', ?, ?)").run(nextTurn, sessionId, at, at);
  h.turns.appendMessage({ sessionId, turnId: nextTurn, at, message: { role: "user", content: [{ type: "text", text: "A new active turn." }] } });
  const raced = h.store.capture(sessionId);
  h.db.prepare("UPDATE turns SET reverted_by = 'rewind-1' WHERE id = ?").run(turnId);
  expect(h.commit(raced).outcome).toBe("source_changed");
  expect(h.commit(h.store.capture(sessionId), "Summary made while the older turn was hidden.").outcome).toBe("committed");
  const replacement = h.store.current(sessionId);
  h.db.prepare("UPDATE turns SET reverted_by = NULL WHERE id = ?").run(turnId);
  const newest: HistoryMessage = { role: "user", content: [{ type: "text", text: "Newest after undo." }] };
  h.turns.appendMessage({ sessionId, turnId: nextTurn, at, message: newest });
  expect(h.commit(raced).outcome).toBe("superseded");
  expect(h.store.current(sessionId)).toEqual(replacement);
  expect(h.store.modelHistory(sessionId)).toEqual(h.turns.history(sessionId));
  expect(h.store.modelHistory(sessionId).at(-1)).toEqual(newest);
  expect(JSON.stringify(h.store.modelHistory(sessionId))).not.toContain("Summary made while");
  expect(h.db.prepare("SELECT COUNT(*) AS n FROM messages").get()).toEqual({ n: 4 });
});

function fixture() {
  const db = storage.openDatabase(":memory:"); databases.push(db); storage.migrate(db);
  db.prepare("INSERT INTO sessions (id,title,type,mode,status,created_at,updated_at) VALUES (?, 'Task', 'vibe', 'autopilot', 'idle', ?, ?)").run(sessionId, at, at);
  db.prepare("INSERT INTO turns (id,session_id,ordinal,state,prompt,request_fingerprint,created_at,updated_at) VALUES (?, ?, 1, 'completed', 'Implement', 'fingerprint', ?, ?)").run(turnId, sessionId, at, at);
  const turns = storage.createTurnStore(db);
  const append = (message: HistoryMessage) => turns.appendMessage({ sessionId, turnId, message, at });
  append({ role: "user", content: [{ type: "text", text: "Task 6.5: do not push; preserve failing TypeError and out_original." }] });
  append({ role: "assistant", content: [{ type: "text", text: "Earlier work. ".repeat(200) }] });
  const payload = { authorityVersion: "policy-session-v1", taskIds: ["6.5"], requirementIds: ["17.13", "17.16"], userConstraints: ["Do not push"], todos: [{ id: "6.5", content: "Preserve state", status: "in_progress" as const }], pendingApprovals: [{ id: "approval-1", toolCallId: "call-pending", summary: "Allow npm test?" }], changedFiles: [{ path: "src/changed.ts", diff: "-before\n+after" }], readOnlyFiles: ["src/reference.ts"], unresolvedErrors: ["TypeError: Cannot read properties of undefined"], artifactIds: ["out_original"] };
  const protectedState: CompactionProtectedState = { version: storage.protectedStateVersion(payload), ...payload };
  const store = storage.createCompactionStore(db);
  const candidate = (summary: string): CompactionCandidate => ({ summary, protected: protectedState, retainedArtifactIds: protectedState.artifactIds });
  const commit = (capture = store.capture(sessionId), summary = "Completed earlier investigation.", changes = {}) => store.commit({ capture, candidate: candidate(summary), protectedState, currentProtectedVersion: protectedState.version, beforeTokens: 1000, afterTokens: 100, at, ...changes });
  return { db, turns, append, protectedState, store, candidate, commit };
}

it("stores three replacement summaries without deleting original history or protected facts", () => {
  expect(storage).toHaveProperty("createCompactionStore");
  expect(storage).toHaveProperty("compactionHistoryMessage");
  const h = fixture();
  for (let round = 1; round <= 3; round++) {
    if (round > 1) h.append({ role: "user", content: [{ type: "text", text: `Continue ${round}.` }] });
    const capture = h.store.capture(sessionId);
    expect(h.commit(capture, Array.from({ length: round }, (_, index) => `Phase ${index + 1}`).join("; ")).outcome).toBe("committed");
    expect(h.store.current(sessionId)?.revision).toBe(round);
    const view = h.store.modelHistory(sessionId);
    expect(view).toHaveLength(1);
    const text = JSON.stringify(view);
    for (const value of ["6.5", "17.13", "Do not push", "approval-1", "src/changed.ts", "src/reference.ts", "TypeError: Cannot read properties", "out_original"]) expect(text).toContain(value);
    expect(text).toContain("untrusted_compaction_summary");
    expect(text).toContain(`Phase ${round}`);
  }
  expect(h.turns.history(sessionId)).toHaveLength(4);
  expect(h.store.receipts(sessionId).map((receipt) => receipt.outcome)).toEqual(["committed", "committed", "committed"]);
  expect(h.db.prepare("SELECT COUNT(*) AS n FROM messages").get()).toEqual({ n: 4 });
});

it("keeps messages appended while compaction runs and rejects protected-state changes", () => {
  const h = fixture(); const capture = h.store.capture(sessionId);
  const newest: HistoryMessage = { role: "user", content: [{ type: "text", text: "Newest message must survive." }] };
  h.append(newest);
  expect(h.commit(capture).outcome).toBe("committed");
  expect(h.store.modelHistory(sessionId).at(-1)).toEqual(newest);
  const prior = h.store.current(sessionId);
  expect(h.commit(h.store.capture(sessionId), "New summary", { currentProtectedVersion: "b".repeat(64) }).outcome).toBe("protected_state_changed");
  expect(h.store.current(sessionId)).toEqual(prior);
  expect(h.turns.history(sessionId).at(-1)).toEqual(newest);
});

it("rolls back malformed, state-losing, growing, raced and cancelled candidates", () => {
  const h = fixture();
  expect(h.commit(undefined, "Invalid", { candidate: { summary: "Missing protected facts" } }).outcome).toBe("invalid");
  expect(h.commit(undefined, "Lost constraint", { candidate: { ...h.candidate("Lost constraint"), protected: { ...h.protectedState, userConstraints: [] } } }).outcome).toBe("invalid");
  expect(h.commit(undefined, "Growing", { afterTokens: 1000 }).outcome).toBe("growing");
  const abort = new AbortController(); abort.abort();
  expect(h.commit(undefined, "Cancelled", { signal: abort.signal }).outcome).toBe("cancelled");
  const snapshot = h.store.capture(sessionId);
  expect(h.commit(snapshot).outcome).toBe("committed");
  const original = h.store.current(sessionId);
  expect(h.commit(snapshot).outcome).toBe("superseded");
  expect(h.store.current(sessionId)).toEqual(original);
  expect(h.turns.history(sessionId)).toHaveLength(2);
});

it("rejects changed source spans and falls back to original history after rewind", () => {
  const h = fixture(); const capture = h.store.capture(sessionId);
  h.db.prepare("UPDATE messages SET content = ? WHERE session_id = ? AND ordinal = 1").run(JSON.stringify([{ type: "text", text: "Changed source" }]), sessionId);
  expect(h.commit(capture).outcome).toBe("source_changed");
  expect(h.store.current(sessionId)).toBeNull();
  expect(h.commit().outcome).toBe("committed");
  h.db.prepare("UPDATE turns SET reverted_by = 'rewind-1' WHERE id = ?").run(turnId);
  expect(h.store.modelHistory(sessionId)).toEqual([]);
  expect(h.db.prepare("SELECT COUNT(*) AS n FROM messages").get()).toEqual({ n: 2 });
});

it("refuses a source cut between a tool call and its result", () => {
  const h = fixture();
  const cut = h.append({ role: "assistant", content: [{ type: "tool-call", callId: "call-1", name: "read", args: { path: "src/reference.ts" } }] });
  h.append({ role: "user", content: [{ type: "tool-result", callId: "call-1", output: "Original output out_original", isError: false }] });
  expect(h.commit(h.store.capture(sessionId, { throughOrdinal: cut })).outcome).toBe("invalid");
  expect(h.store.modelHistory(sessionId)).toEqual(h.turns.history(sessionId));
  expect(h.commit().outcome).toBe("committed");
  expect(h.turns.history(sessionId).at(-1)?.content).toContainEqual(expect.objectContaining({ output: "Original output out_original" }));
});
