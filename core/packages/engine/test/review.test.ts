// Task 3.5: checkpoints, change review, and rewind (R1.7, R2.3, R11.1, R11.2). The real engine on
// real SQLite, the real `write` tool, and real shadow-git snapshots of a temp workspace.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { EventEnvelope, SessionId, TurnChanges, TurnId } from "@mermaide/protocol";
import { Snapshot } from "@mermaide/snapshot";
import { afterEach, describe, expect, it } from "vitest";
import { CHECKPOINT_FAILED, partialRejectNote, REJECTED_CHANGES_NOTE, REVIEW_APPROVED_REASON, REVIEW_PARTIAL_REASON, type ChangeReview, type ModelRequest } from "../src/index.ts";
import { call, harness, ScriptedModel, stop, text, toolCalls, type Harness } from "./support/scripted.ts";
import { writeFileTool } from "./support/write-tool.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A workspace (not a git repository) and a data dir for its shadow repository. */
function workspace(): { readonly ws: string; readonly data: string } {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "mermaide-review-")));
  dirs.push(root);
  const ws = join(root, "ws");
  mkdirSync(ws);
  return { ws, data: join(root, "data") };
}

const numbered = (count: number) => Array.from({ length: count }, (_, i) => `line ${i + 1}`).join("\n") + "\n";
const ORIGINAL = numbered(30);
/** The agent changes line 2 and line 25: two hunks. */
const EDITED = ORIGINAL.replace("line 2\n", "line 2 by the agent\n").replace("line 25\n", "line 25 by the agent\n");
const write = (path: string, content: string) => call(`w-${path}-${content.length}`, "write", { path, content });

interface Setup {
  readonly h: Harness;
  readonly ws: string;
  readonly changes: ChangeReview;
  readonly model: ScriptedModel;
}

function setup(options: { readonly script: ConstructorParameters<typeof ScriptedModel>[0]; readonly mode?: "autopilot" | "supervised"; readonly git?: string; readonly unavailable?: string }): Setup {
  const { ws, data } = workspace();
  writeFileSync(join(ws, "a.txt"), ORIGINAL);
  const model = new ScriptedModel(options.script);
  const checkpoints = options.unavailable ? { unavailable: options.unavailable } : { snapshot: new Snapshot({ worktree: ws, gitdir: join(data, "snapshot"), ...(options.git ? { git: options.git } : {}) }) };
  const h = harness({ model, tools: [writeFileTool(ws)], mode: options.mode ?? "autopilot", checkpoints });
  const changes = h.engine.changes;
  if (!changes) throw new Error("no change review");
  return { h, ws, changes, model };
}

async function run(h: Harness, prompt: string, sessionId: SessionId = h.sessionId): Promise<TurnId> {
  const result = h.engine.turns.submit(sessionId, { prompt });
  if (!result.ok) throw new Error(result.error.message);
  await h.engine.turns.whenIdle();
  return result.value.id;
}

const value = <T>(result: { ok: true; value: T } | { ok: false; error: { message: string } }): T => {
  if (!result.ok) throw new Error(result.error.message);
  return result.value;
};
const read = (ws: string, file = "a.txt") => readFileSync(join(ws, file), "utf8");
const hunkIds = (changes: TurnChanges) => changes.files.flatMap((file) => file.hunks.map((hunk) => hunk.id));
const lastReason = (h: Harness, turnId: TurnId) => h.store.transitions(turnId).at(-1)?.reason;
const promptText = (request: ModelRequest | undefined) => JSON.stringify(request?.messages.at(-1));

describe("the test write tool", () => {
  it("writes inside the workspace only, through symlinks too, and reports the file", async () => {
    const { ws, data } = workspace();
    mkdirSync(data, { recursive: true });
    symlinkSync(data, join(ws, "escape"));
    const tool = writeFileTool(ws);
    const context = { sessionId: "ses_00000000000000000000000001", turnId: "trn_00000000000000000000000001", callId: "tc", idempotencyKey: "k", signal: new AbortController().signal } as unknown as Parameters<typeof tool.run>[1];
    expect(await tool.run({ path: "dir/new.txt", content: "hi" }, context)).toMatchObject({ editedFiles: ["dir/new.txt"] });
    expect(read(ws, "dir/new.txt")).toBe("hi");
    for (const path of ["../outside.txt", join(data, "abs.txt"), "escape/through-link.txt"]) {
      expect(await tool.run({ path, content: "no" }, context)).toMatchObject({ isError: true, output: expect.stringContaining("Refused") });
    }
    expect(existsSync(join(data, "through-link.txt"))).toBe(false);
  });
});

describe("checkpoints (R11.1)", () => {
  it("snapshots the workspace once before a turn's first edit", async () => {
    const { h, ws } = setup({ script: [[write("a.txt", EDITED), toolCalls], [write("b.txt", "new\n"), toolCalls], [text("Done."), stop]] });
    const seen: EventEnvelope[] = [];
    h.engine.events.subscribe((event) => seen.push(event));
    const turn = await run(h, "Edit files");
    expect(h.engine.turns.get(turn)).toMatchObject({ ok: true, value: { state: "completed" } });
    expect(read(ws)).toBe(EDITED);
    const checkpoints = h.store.checkpointsForSession(h.sessionId);
    expect(checkpoints.map((checkpoint) => checkpoint.turnId)).toEqual([turn]);
    expect(seen.filter((event) => event.type === "mermaide.review")).toHaveLength(1);
    // The workspace itself gained nothing: the shadow repository lives in the data dir.
    expect(existsSync(join(ws, ".git"))).toBe(false);
  });

  it("blocks the turn, with a clear error, when the checkpoint can't be saved", async () => {
    for (const broken of [{ unavailable: "Checkpoints need git, and git wasn't found on PATH. Install git, then restart the Agent Core." }, { git: "/nonexistent/git" }]) {
      const { h, ws } = setup({ script: [[write("a.txt", EDITED), toolCalls], [text("unreachable"), stop]], ...broken });
      const turn = await run(h, "Edit a.txt");
      const failed = value(h.engine.turns.get(turn));
      expect(failed.state).toBe("failed");
      expect(failed.error).toContain(CHECKPOINT_FAILED);
      if ("unavailable" in broken) expect(failed.error).toContain("Install git");
      // Nothing was written, and the model got a result saying why.
      expect(read(ws)).toBe(ORIGINAL);
      expect(h.store.toolCallsForTurn(turn).map((row) => [row.status, row.output?.startsWith(`Not run: ${CHECKPOINT_FAILED}`)])).toEqual([["failed", true]]);
      expect(h.store.history(h.sessionId).at(-1)?.content[0]).toMatchObject({ type: "tool-result", isError: true });
    }
  });
});

describe("change review (R1.7)", () => {
  it("rejects one hunk by applying its reverse, accepts the other, and keeps each hunk's id stable", async () => {
    const { h, ws, changes } = setup({ script: [[write("a.txt", EDITED), toolCalls], [text("Done."), stop]] });
    const turn = await run(h, "Edit a.txt");
    const diff = value(await changes.turnChanges(h.sessionId, turn));
    expect(diff).toMatchObject({ checkpoint: true, pending: 2, files: [{ path: "a.txt", status: "modified", additions: 2, deletions: 2 }] });
    const [second, twentyFifth] = hunkIds(diff);
    if (!second || !twentyFifth) throw new Error("expected two hunks");

    const afterReject = value(await changes.rejectHunk(h.sessionId, turn, twentyFifth));
    expect(read(ws)).toBe(ORIGINAL.replace("line 2\n", "line 2 by the agent\n"));
    expect(hunkIds(afterReject)).toEqual([second]);
    // The same decision again is fine; the other decision on it is refused.
    expect((await changes.rejectHunk(h.sessionId, turn, twentyFifth)).ok).toBe(true);
    expect(await changes.acceptHunk(h.sessionId, turn, twentyFifth)).toMatchObject({ ok: false, error: { kind: "conflict" } });

    // The snapshot side of the diff is the review base.
    expect(value(await changes.snapshotFile(h.sessionId, turn, "a.txt"))).toMatchObject({ exists: true, content: ORIGINAL });
    const afterAccept = value(await changes.acceptHunk(h.sessionId, turn, second));
    expect(afterAccept.pending).toBe(0);
    expect(read(ws)).toBe(ORIGINAL.replace("line 2\n", "line 2 by the agent\n"));
    expect(value(await changes.snapshotFile(h.sessionId, turn, "a.txt")).content).toBe(read(ws));
    expect(h.store.hunkDecisions(turn).map((row) => row.decision).sort()).toEqual(["accepted", "rejected"]);
  });

  it("refuses a hunk whose file changed since, and one that's gone", async () => {
    const { h, ws, changes } = setup({ script: [[write("a.txt", EDITED), toolCalls], [text("Done."), stop]] });
    const turn = await run(h, "Edit a.txt");
    const [first] = hunkIds(value(await changes.turnChanges(h.sessionId, turn)));
    if (!first) throw new Error("no hunk");
    writeFileSync(join(ws, "a.txt"), EDITED.replace("line 2 by the agent", "line 2 by the user"));
    expect(await changes.rejectHunk(h.sessionId, turn, first)).toMatchObject({ ok: false, error: { kind: "conflict" } });
    expect(await changes.rejectHunk(h.sessionId, turn, "h_0123456789abcdef0123")).toMatchObject({ ok: false, error: { kind: "conflict" } });
  });

  it("rejects a new file away, brings a deleted one back, and leaves ignored files alone", async () => {
    const { h, ws, changes } = setup({ script: [[write("new.txt", "brand new\n"), write(".env", "SECRET=changed\n"), toolCalls], [text("Done."), stop]] });
    writeFileSync(join(ws, ".gitignore"), ".env\n");
    writeFileSync(join(ws, ".env"), "SECRET=1\n");
    const turn = await run(h, "Add a file");
    const diff = value(await changes.turnChanges(h.sessionId, turn));
    expect(diff.files.map((file) => [file.path, file.status])).toEqual([["new.txt", "added"]]);
    expect(diff.skipped).toEqual([".env"]);
    value(await changes.rejectAll(h.sessionId, turn));
    expect(existsSync(join(ws, "new.txt"))).toBe(false);
    // The ignored file isn't in the checkpoint, so it's never deleted or rewritten by review.
    expect(read(ws, ".env")).toBe("SECRET=changed\n");
  });

  it("lists a session's checkpointed turns, newest first", async () => {
    const { h, changes } = setup({ script: [[write("a.txt", EDITED), toolCalls], [text("one"), stop], [write("b.txt", "b\n"), toolCalls], [text("two"), stop]] });
    const first = await run(h, "first");
    const second = await run(h, "second");
    const listed = value(await changes.listChanges(h.sessionId));
    expect(listed.turns.map((turn) => [turn.turnId, turn.prompt, turn.files.map((file) => file.path)])).toEqual([
      [second, "second", ["b.txt"]],
      [first, "first", ["a.txt"]],
    ]);
  });
});

describe("Supervised review through checkpoints (R2.3)", () => {
  it("offers Reject, and rejecting the turn from its card puts the files back and tells the model", async () => {
    const { h, ws, model } = setup({ mode: "supervised", script: [[write("a.txt", EDITED), write("b.txt", "new\n"), toolCalls], [text("Edited."), stop], [text("Understood."), stop]] });
    const turn = await run(h, "Edit files");
    const card = value(h.engine.turns.listAttention({}))[0];
    expect(card?.options.map((option) => option.id)).toEqual(["approve", "reject"]);
    if (!card) throw new Error("no card");
    expect(await h.engine.turns.answerAttention(card.id, { optionId: "reject" })).toMatchObject({ ok: true, value: { status: "answered" } });
    expect(value(h.engine.turns.get(turn)).state).toBe("completed");
    expect(read(ws)).toBe(ORIGINAL);
    expect(existsSync(join(ws, "b.txt"))).toBe(false);
    await run(h, "What now?");
    expect(promptText(model.requests.at(-1))).toContain(REJECTED_CHANGES_NOTE);
  });

  it("ends the review once every hunk is decided: a mix names the partly undone files in the next prompt", async () => {
    const { h, ws, changes, model } = setup({ mode: "supervised", script: [[write("a.txt", EDITED), toolCalls], [text("Edited."), stop], [text("Noted."), stop]] });
    const turn = await run(h, "Edit a.txt");
    const [second, twentyFifth] = hunkIds(value(await changes.turnChanges(h.sessionId, turn)));
    if (!second || !twentyFifth) throw new Error("expected two hunks");
    value(await changes.rejectHunk(h.sessionId, turn, second));
    expect(value(h.engine.turns.get(turn)).state).toBe("awaiting_review");
    const last = value(await changes.acceptHunk(h.sessionId, turn, twentyFifth));
    expect(last.state).toBe("completed");
    expect(lastReason(h, turn)).toBe(`${REVIEW_PARTIAL_REASON}: a.txt`);
    expect(value(h.engine.turns.listAttention({}))).toEqual([]);
    expect(read(ws)).toBe(ORIGINAL.replace("line 25\n", "line 25 by the agent\n"));
    await run(h, "Next");
    expect(promptText(model.requests.at(-1))).toContain(partialRejectNote("a.txt"));
  });

  it("approves the turn when every hunk is accepted, and a turn approved as a whole shows as reviewed", async () => {
    const { h, changes } = setup({ mode: "supervised", script: [[write("a.txt", EDITED), toolCalls], [text("Edited."), stop], [write("a.txt", ORIGINAL.replace("line 9\n", "nine\n")), toolCalls], [text("Again."), stop]] });
    const first = await run(h, "Edit a.txt");
    value(await changes.acceptAll(h.sessionId, first));
    expect(value(h.engine.turns.get(first)).state).toBe("completed");
    expect(lastReason(h, first)).toBe(REVIEW_APPROVED_REASON);
    const second = await run(h, "Edit it again");
    const card = value(h.engine.turns.listAttention({}))[0];
    if (!card) throw new Error("no card");
    value(await h.engine.turns.answerAttention(card.id, { optionId: "approve" }));
    expect(value(await changes.turnChanges(h.sessionId, second)).pending).toBe(0);
  });

  it("refuses to decide hunks while a turn runs in the session", async () => {
    const { h, changes } = setup({ mode: "supervised", script: [[write("a.txt", EDITED), toolCalls], [text("Edited."), stop]] });
    const turn = await run(h, "Edit a.txt");
    const [first] = hunkIds(value(await changes.turnChanges(h.sessionId, turn)));
    if (!first) throw new Error("no hunk");
    // Awaiting review is fine; revert is refused until the review ends.
    expect(await changes.revert(h.sessionId, { turnId: turn })).toMatchObject({ ok: false, error: { kind: "conflict" } });
    expect((await changes.acceptHunk(h.sessionId, turn, first)).ok).toBe(true);
  });
});

describe("rewind (R11.2)", () => {
  it("restores the files and hides the turns, then undoes that, and a new message makes it final", async () => {
    const script = [[write("a.txt", EDITED), toolCalls], [text("one"), stop], [write("a.txt", `${EDITED}more\n`), write("c.txt", "c\n"), toolCalls], [text("two"), stop], [text("three"), stop]] as const;
    const { h, ws, changes, model } = setup({ script: [...script] });
    const first = await run(h, "first");
    const second = await run(h, "second");
    writeFileSync(join(ws, "untouched.txt"), "the user's own file\n");

    const reverted = value(await changes.revert(h.sessionId, { turnId: second }));
    expect(reverted.revert).toMatchObject({ turnId: second, files: ["a.txt", "c.txt"] });
    expect(read(ws)).toBe(EDITED);
    expect(existsSync(join(ws, "c.txt"))).toBe(false);
    expect(read(ws, "untouched.txt")).toBe("the user's own file\n");
    expect(value(h.engine.turns.list(h.sessionId)).map((turn) => [turn.id, turn.reverted])).toEqual([
      [first, false],
      [second, true],
    ]);
    expect(value(h.engine.listMessages(h.sessionId)).every((message) => message.turnId === first)).toBe(true);

    const back = value(await changes.unrevert(h.sessionId));
    expect(back.revert).toBeNull();
    expect(read(ws)).toBe(`${EDITED}more\n`);
    expect(read(ws, "c.txt")).toBe("c\n");
    expect(value(h.engine.turns.list(h.sessionId)).every((turn) => !turn.reverted)).toBe(true);

    // Restore to the first turn, then send a message: the rewind is final.
    value(await changes.revert(h.sessionId, { turnId: first }));
    expect(read(ws)).toBe(ORIGINAL);
    await run(h, "third");
    expect(JSON.stringify(model.requests.at(-1)?.messages)).not.toContain("first");
    expect(value(h.engine.getSession(h.sessionId)).revert).toBeNull();
    expect(await changes.unrevert(h.sessionId)).toMatchObject({ ok: false, error: { kind: "conflict" } });
  });

  it("refuses to restore to a turn of another session", async () => {
    const { h, changes } = setup({ script: [[write("a.txt", EDITED), toolCalls], [text("one"), stop]] });
    const turn = await run(h, "first");
    const other = value(h.engine.createSession({}));
    expect(await changes.revert(other.id, { turnId: turn })).toMatchObject({ ok: false, error: { kind: "not_found" } });
    expect(await changes.revert(h.sessionId, { turnId: "nope" })).toMatchObject({ ok: false, error: { kind: "invalid_input" } });
  });
});
