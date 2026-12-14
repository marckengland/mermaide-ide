import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { SessionId, TurnId } from "@mermaide/protocol";
import * as storage from "../src/index.ts";

const sid = SessionId.parse("ses_00000000000000000000000000"), other = SessionId.parse("ses_00000000000000000000000001"), turn = TurnId.parse("trn_00000000000000000000000000");
const at = "2026-11-05T00:00:00.000Z", databases: storage.Db[] = [], roots: string[] = [];
afterEach(() => { for (const db of databases.splice(0)) db.close(); for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
function fixture(file = ":memory:") {
  const db = storage.openDatabase(file); databases.push(db); storage.migrate(db);
  for (const id of [sid, other]) db.prepare("INSERT OR IGNORE INTO sessions (id,title,type,mode,status,created_at,updated_at) VALUES (?, 'Artifact fixture', 'vibe', 'autopilot', 'idle', ?, ?)").run(id, at, at);
  const store = storage.createArtifactStore(db, { redact: text => text.replaceAll("private-canary", "[redacted]"), now: () => at });
  return { db, store };
}

it("saves immutable redacted documents, diagrams, code and PNG with metadata-only listings", () => {
  const h = fixture();
  const inputs = [
    { kind: "document" as const, title: "private-canary notes", content: "# private-canary\nDurable output." },
    { kind: "diagram" as const, title: "Flow", content: "flowchart LR\n A --> B" },
    { kind: "code" as const, title: "Example", content: "export const value = 42;", language: "ts" },
    { kind: "image" as const, title: "Pixel", content: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==" },
  ];
  for (const [index, input] of inputs.entries()) {
    const saved = h.store.save(sid, { ...input, operationKey: "save-" + index });
    expect(saved.id).toMatch(/^art_[a-f0-9]{32}$/); expect(saved.sessionId).toBe(sid);
    expect(h.store.save(sid, { ...input, operationKey: "save-" + index }).id).toBe(saved.id);
    const read = h.store.get(sid, saved.id)!;
    expect(read.artifact).toEqual(saved); expect(read.content).not.toContain("private-canary");
    expect(h.store.get(other, saved.id)).toBeUndefined();
  }
  const listed = h.store.list(sid); expect(listed).toHaveLength(4);
  expect(JSON.stringify(listed)).not.toMatch(/Durable output|export const|iVBOR|private-canary/);
  expect(() => h.store.save(sid, { kind: "code", title: "Different", content: "changed", operationKey: "save-0" })).toThrow(/different|identity/i);
});

it("refuses foreign turns, malformed images, oversized content and session quota overflow", () => {
  const h = fixture();
  h.db.prepare("INSERT INTO turns (id,session_id,ordinal,state,prompt,request_fingerprint,created_at,updated_at) VALUES (?, ?, 1, 'completed', 'Fixture', 'fingerprint', ?, ?)").run(turn, other, at, at);
  const request = { kind: "document" as const, title: "Output", content: "Safe text", operationKey: "one" };
  expect(() => h.store.save(sid, { ...request, turnId: turn })).toThrow(/turn|session/i);
  expect(() => h.store.save(sid, { ...request, kind: "image", content: Buffer.from("<svg onload='unsafe()'>").toString("base64") })).toThrow(/PNG|image/i);
  expect(() => h.store.save(sid, { ...request, content: "x".repeat(256 * 1024 + 1) })).toThrow(/limit|large/i);
  for (let index = 0; index < 100; index++) h.store.save(sid, { ...request, operationKey: "quota-" + index });
  expect(() => h.store.save(sid, { ...request, operationKey: "overflow" })).toThrow(/limit|quota/i);
  expect(h.store.list(sid)).toHaveLength(100);
});

it("reopens artifacts from disk and removes them with their session", () => {
  const root = mkdtempSync(join(tmpdir(), "mermaide-artifact-")); roots.push(root); const file = join(root, "workspace.db");
  const h = fixture(file), saved = h.store.save(sid, { kind: "document", title: "Reopen", content: "Persistent", operationKey: "restart" });
  h.db.close(); databases.splice(databases.indexOf(h.db), 1);
  const reopened = fixture(file); expect(reopened.store.get(sid, saved.id)?.content).toBe("Persistent");
  reopened.db.prepare("DELETE FROM sessions WHERE id = ?").run(sid);
  expect(reopened.db.prepare("SELECT COUNT(*) AS n FROM artifacts").get()).toEqual({ n: 0 });
});
