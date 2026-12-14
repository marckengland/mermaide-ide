import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { SessionId, TurnId } from "@mermaide/protocol";
import { createResearchStore, migrate, openDatabase, type Db } from "../src/index.ts";

const sid = SessionId.parse("ses_00000000000000000000000000"), other = SessionId.parse("ses_00000000000000000000000001"), tid = TurnId.parse("trn_00000000000000000000000000");
const at = "2026-11-06T00:00:00.000Z", databases: Db[] = [], roots: string[] = [];
afterEach(() => { for (const db of databases.splice(0)) db.close(); for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
function fixture(file = ":memory:") {
  const db = openDatabase(file); databases.push(db); migrate(db);
  for (const id of [sid, other]) db.prepare("INSERT OR IGNORE INTO sessions (id,title,type,mode,status,created_at,updated_at) VALUES (?, 'Research', 'vibe', 'autopilot', 'idle', ?, ?)").run(id, at, at);
  db.prepare("INSERT OR IGNORE INTO turns (id,session_id,ordinal,state,prompt,request_fingerprint,created_at,updated_at) VALUES (?, ?, 1, 'completed', 'Research', 'fingerprint', ?, ?)").run(tid, sid, at, at);
  return { db, store: createResearchStore(db, { redact: text => text.replaceAll("private-canary", "[redacted]"), now: () => at }) };
}
it("saves redacted sources once per turn and enforces turn/session ownership", () => {
  const h = fixture(), source = { url: "https://example.test/guide?token=private-canary", title: "private-canary Guide", kind: "page" as const };
  h.store.record({ sessionId: sid, turnId: tid }, source); h.store.record({ sessionId: sid, turnId: tid }, source);
  expect(h.store.list(sid)).toEqual([{ sessionId: sid, turnId: tid, url: "https://example.test/guide", title: "[redacted] Guide", kind: "page", fetchedAt: at }]);
  expect(h.store.list(other)).toEqual([]);
  expect(() => h.store.record({ sessionId: other, turnId: tid }, source)).toThrow(/session|turn/i);
  expect(() => h.store.record({ sessionId: sid, turnId: tid }, { ...source, url: "file:///etc/passwd" })).toThrow();
});
it("replays sources after restart and cascades removal with the session", () => {
  const root = mkdtempSync(join(tmpdir(), "mermaide-research-")); roots.push(root); const file = join(root, "core.db"), h = fixture(file);
  h.store.record({ sessionId: sid, turnId: tid }, { url: "https://example.test/guide", title: "Guide", kind: "search" });
  h.db.close(); databases.splice(databases.indexOf(h.db), 1);
  const reopened = fixture(file); expect(reopened.store.list(sid)).toHaveLength(1);
  reopened.db.prepare("DELETE FROM turns WHERE id = ?").run(tid);
  reopened.db.prepare("DELETE FROM sessions WHERE id = ?").run(sid);
  expect(reopened.db.prepare("SELECT COUNT(*) AS n FROM research_sources").get()).toEqual({ n: 0 });
});
