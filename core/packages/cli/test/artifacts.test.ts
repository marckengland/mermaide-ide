import { expect, it } from "vitest";
import { createArtifactStore, migrate, openDatabase } from "@mermaide/storage";
import { SessionId, TurnId } from "@mermaide/protocol";
import { artifactTool } from "../src/artifacts.ts";

it("binds artifact tools to the calling session and turn, reuses retries and emits metadata only", async () => {
  const db = openDatabase(":memory:"); migrate(db);
  const sessionId = SessionId.parse("ses_00000000000000000000000000"), turnId = TurnId.parse("trn_00000000000000000000000000"), at = new Date().toISOString();
  db.prepare("INSERT INTO sessions (id,title,type,mode,status,created_at,updated_at) VALUES (?, 'Fixture', 'vibe', 'autopilot', 'idle', ?, ?)").run(sessionId, at, at);
  db.prepare("INSERT INTO turns (id,session_id,ordinal,state,prompt,request_fingerprint,created_at,updated_at) VALUES (?, ?, 1, 'completed', 'Fixture', 'fp', ?, ?)").run(turnId, sessionId, at, at);
  const store = createArtifactStore(db, { redact: text => text }), events: unknown[] = [], tool = artifactTool(store, event => events.push(event));
  const context = { sessionId, turnId, step: 1, callId: "call-fixture", idempotencyKey: "stable-artifact-call", signal: new AbortController().signal };
  try {
    const args = { action: "save", kind: "document", title: "Result", content: "Durable fixture output" };
    const first = await tool.run(args, context), retry = await tool.run(args, context);
    expect(retry.output).toBe(first.output); expect(store.list(sessionId)).toHaveLength(1);
    expect(first.output).not.toContain(args.content); expect(JSON.stringify(events)).not.toContain(args.content);
    expect(store.list(sessionId)[0]?.turnId).toBe(turnId);
    const read = await tool.run({ action: "read", id: store.list(sessionId)[0]!.id }, context); expect(read.output).toContain(args.content);
    const denied = await tool.run({ ...args, sessionId: "another-session" }, context); expect(denied.isError).toBe(true); expect(store.list(sessionId)).toHaveLength(1);
  } finally { db.close(); }
});
