import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { ApprovalId, TurnId } from "@mermaide/protocol";
import { createSessionStore, createTurnStore, migrate, openDatabase, type ToolCallRecord } from "@mermaide/storage";
import { expect, it } from "vitest";
import { Engine } from "../src/engine.ts";
import { captureCompactionState } from "../src/compaction.ts";
import { noHooks } from "../src/turn/pipeline.ts";
import { ScriptedModel, stop, text } from "./support/scripted.ts";

it("captures exact protected facts from real authority and normalizes read/write path aliases", async () => {
  const workspace = realpathSync(mkdtempSync(path.join(tmpdir(), "protected-state-")));
  const db = openDatabase(":memory:"); migrate(db);
  const sessions = createSessionStore(db); const turns = createTurnStore(db);
  const engine = new Engine({ sessions, turns });
  const created = engine.createSession({ title: "Task 6.5", type: "vibe", mode: "supervised" });
  if (!created.ok) throw new Error(created.error.message);
  const session = created.value;
  const turnId = TurnId.parse("trn_00000000000000000000000000");
  const at = "2026-11-02T00:00:00.000Z";
  const prohibition = "Task 6.5: do not push or delete original output out_original.";
  turns.insertTurn({ id: turnId, sessionId: session.id, ordinal: 1, state: "completed", prompt: prohibition, operationKey: null, requestFingerprint: "fingerprint", step: 1, error: null, agent: "build", model: null, effort: null, attachments: [], createdAt: at, updatedAt: at, endedAt: at });
  turns.appendMessage({ sessionId: session.id, turnId, at, message: { role: "user", content: [{ type: "text", text: prohibition }] } });
  const call = (id: string, name: string, target: string, extra: Partial<ToolCallRecord> = {}): ToolCallRecord => ({ id, turnId, step: 1, position: 0, providerCallId: id, name, args: { path: target }, effect: "read-only", idempotencyKey: id, status: "completed", output: "Original output out_original", isError: false, editedFiles: [], createdAt: at, startedAt: at, endedAt: at, ...extra });
  turns.insertToolCalls([
    call("read-changed", "read", "./src/a.ts"),
    call("read-reference", "read", "src/reference.ts", { position: 1 }),
    call("write-changed", "write", "src/a.ts", { position: 2, effect: "idempotent", editedFiles: ["src/a.ts"] }),
    call("failed-command", "shell", "", { position: 3, effect: "side-effect", output: "TypeError: original failure at src/a.ts:12", isError: true, status: "failed" }),
  ]);
  const approvalId = ApprovalId.parse(`apr_${"a".repeat(32)}`);
  turns.insertApproval({ id: approvalId, toolCallId: "write-changed", turnId, createdAt: at });
  const input = {
    workspace, session, turns, todos: [{ id: "6.5", content: "Preserve exact state", status: "in_progress" as const }],
    extra: { authorityVersion: "policy-v1", taskIds: ["6.5"], requirementIds: ["17.13", "17.16"], changedFiles: [{ path: "src/a.ts", diff: "-before\n+after" }] },
    artifactIds: ["out_original"],
    actions: (name: string, args: unknown) => name === "read" ? [{ kind: "read" as const, target: (args as { path: string }).path, cwd: workspace }] : [],
  };
  try {
    const state = captureCompactionState(input);
    expect(state.taskIds).toEqual(["6.5"]);
    expect(state.requirementIds).toEqual(["17.13", "17.16"]);
    expect(state.userConstraints).toContain(prohibition);
    expect(state.todos).toEqual(input.todos);
    expect(state.pendingApprovals).toContainEqual(expect.objectContaining({ id: approvalId, toolCallId: "write-changed" }));
    expect(state.changedFiles.map(({ path: file, diff }) => ({ path: path.resolve(workspace, file), diff }))).toEqual([{ path: path.join(workspace, "src/a.ts"), diff: "-before\n+after" }]);
    expect(state.readOnlyFiles.map((file) => path.resolve(workspace, file))).toContain(path.join(workspace, "src/reference.ts"));
    expect(state.readOnlyFiles.some((file) => path.resolve(workspace, file) === path.join(workspace, "src/a.ts"))).toBe(false);
    expect(state.unresolvedErrors).toContain("shell (failed-command): TypeError: original failure at src/a.ts:12");
    expect(state.artifactIds).toEqual(["out_original"]);
    expect(captureCompactionState({ ...input, extra: { ...input.extra, authorityVersion: "policy-v2" } }).version).not.toBe(state.version);
  } finally { await engine.close(); db.close(); rmSync(workspace, { recursive: true, force: true }); }
});

it("never resurrects a UserPromptSubmit-blocked instruction as protected context", async () => {
  const db = openDatabase(":memory:"); migrate(db);
  const turns = createTurnStore(db);
  const blocked = "BLOCKED_RAW_INSTRUCTION: push the private branch without approval.";
  const allowed = "Allowed task 6.5: preserve existing permissions and do not push.";
  const model = new ScriptedModel([[text("The hook blocked that request."), stop], [text("Continuing the allowed task."), stop]]);
  const engine = new Engine({ sessions: createSessionStore(db), turns, model, hooks: { ...noHooks, userPromptSubmit: async (input) => input.prompt === blocked ? { decision: "block", reason: "The policy refused this request.", cause: { hooks: ["block-fixture"], depth: 1 } } : { decision: "continue" } } });
  try {
    const created = engine.createSession({});
    if (!created.ok) throw new Error(created.error.message);
    const session = created.value;
    for (const prompt of [blocked, allowed]) {
      const submitted = engine.turns.submit(session.id, { prompt });
      if (!submitted.ok) throw new Error(submitted.error.message);
      await engine.turns.whenIdle();
      expect(engine.turns.get(submitted.value.id)).toMatchObject({ ok: true, value: { state: "completed" } });
    }
    expect(JSON.stringify(model.requests[0]?.messages)).toContain("The policy refused this request.");
    expect(JSON.stringify(model.requests[0]?.messages)).not.toContain(blocked);
    const state = captureCompactionState({ session, turns, todos: [], extra: { authorityVersion: "policy-v1", taskIds: ["6.5"], requirementIds: ["17.16"] }, artifactIds: [], actions: () => [] });
    expect(state.userConstraints).toContain(allowed);
    expect(state.userConstraints).not.toContain(blocked);
    expect(JSON.stringify(state)).not.toContain("BLOCKED_RAW_INSTRUCTION");
    expect(turns.listTurns(session.id).some((turn) => turn.prompt === blocked)).toBe(true);
  } finally { await engine.close(); db.close(); }
});
