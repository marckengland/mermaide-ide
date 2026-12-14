import { afterEach, expect, it } from "vitest";
import { Session, SessionId, TurnId } from "@mermaide/protocol";
import { createCompanionReader, createSessionStore, createTurnStore, migrate, openDatabase } from "../src/index.ts";

const open: ReturnType<typeof openDatabase>[] = [];
afterEach(() => { for (const db of open.splice(0)) db.close(); });
const at = "2026-11-04T00:00:00.000Z", id = SessionId.parse("ses_00000000000000000000000001"), turnId = TurnId.parse("trn_00000000000000000000000001");
function fixture() {
  const db = openDatabase(":memory:"); open.push(db); migrate(db);
  const sessions = createSessionStore(db), turns = createTurnStore(db);
  sessions.insert(Session.parse({ id, title: "Current session", titleSource: "user", type: "vibe", mode: "autopilot", status: "idle", pinned: false, model: null, effort: null, agent: "build", createdAt: at, updatedAt: at }));
  turns.insertTurn({ id: turnId, sessionId: id, ordinal: 1, state: "completed", prompt: "hello", operationKey: null, requestFingerprint: "fixture", step: 1, error: null, agent: "build", model: null, effort: null, attachments: [], createdAt: at, updatedAt: at, endedAt: at });
  return { db, sessions, turns, reader: createCompanionReader(db) };
}

it("pages bounded recent history without changing or losing the stored conversation", () => {
  const { db, reader, turns } = fixture();
  for (let index = 1; index <= 20; index++) turns.appendMessage({ sessionId: id, turnId, message: { role: index % 2 ? "user" : "assistant", content: [{ type: "text", text: "message " + index }] }, at });
  const recent = reader.messages(id);
  expect(recent?.messages.map(message => message.ordinal)).toEqual([13, 14, 15, 16, 17, 18, 19, 20]);
  expect(recent?.before).toBe(13);
  const middle = reader.messages(id, recent!.before!);
  expect(middle?.messages.map(message => message.ordinal)).toEqual([5, 6, 7, 8, 9, 10, 11, 12]);
  const first = reader.messages(id, middle!.before!);
  expect(first?.messages.map(message => message.ordinal)).toEqual([1, 2, 3, 4]); expect(first?.before).toBeNull();
  expect((db.prepare("SELECT COUNT(*) AS n FROM messages").get() as { n: number }).n).toBe(20);
  expect(reader.messages(SessionId.parse("ses_00000000000000000000000002"))).toBeUndefined();
});

it("never parses oversized message bodies and clips multibyte text to the phone budget", () => {
  const { reader, turns } = fixture();
  turns.appendMessage({ sessionId: id, turnId, message: { role: "user", content: [{ type: "text", text: "large message".repeat(100000) }] }, at });
  turns.appendMessage({ sessionId: id, turnId, message: { role: "assistant", content: [{ type: "text", text: "日本語".repeat(1000) }] }, at });
  const messages = reader.messages(id)!.messages;
  expect(messages[0]).toMatchObject({ ordinal: 1, text: "", truncated: true });
  expect(messages[1]!.truncated).toBe(true);
  expect(new TextEncoder().encode(messages[1]!.text).length).toBeLessThanOrEqual(2000);
  expect(messages[1]!.text).not.toContain("\ufffd");
  expect(() => reader.messages(id, -1)).toThrow(/cursor/i);
});

it("pages pinned and recent sessions using a stable cursor within the current workspace database", () => {
  const { reader, sessions } = fixture();
  for (let index = 2; index <= 30; index++) sessions.insert(Session.parse({ id: "ses_" + String(index).padStart(26, "0"), title: "Session " + index, titleSource: "user", type: "vibe", mode: "autopilot", status: "idle", pinned: index === 2, model: null, effort: null, agent: "build", createdAt: at, updatedAt: at }));
  const page = reader.sessions();
  expect(page.sessions).toHaveLength(20); expect(page.sessions[0]!.id).toBe("ses_00000000000000000000000002");
  const older = reader.sessions(page.cursor!);
  expect(older.sessions).toHaveLength(10); expect(older.cursor).toBeNull();
  expect(new Set([...page.sessions, ...older.sessions].map(session => session.id)).size).toBe(30);
  expect(() => reader.sessions("malformed cursor")).toThrow(/cursor/i);
});
