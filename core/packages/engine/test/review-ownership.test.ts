import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Snapshot } from "@mermaide/snapshot";
import { createSessionStore } from "@mermaide/storage";
import { ChangeReview } from "../src/index.ts";
import { afterEach, describe, expect, it } from "vitest";
import { call, harness, ScriptedModel, stop, text, toolCalls } from "./support/scripted.ts";
import { writeFileTool } from "./support/write-tool.ts";

const roots: string[] = [];
const original = Array.from({ length: 30 }, (_, index) => `line ${index + 1}\n`).join("");
const firstEdit = original.replace("line 2\n", "first turn\n");
const write = (file: string, content: string) => call(`write-${file}-${content.length}`, "write", { path: file, content });

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function setup(script: ConstructorParameters<typeof ScriptedModel>[0]) {
  const temporary = realpathSync(mkdtempSync(join(tmpdir(), "mermaide-review-ownership-")));
  roots.push(temporary);
  const root = join(temporary, "workspace");
  mkdirSync(root);
  writeFileSync(join(root, "a.txt"), original);
  const snapshot = new Snapshot({ worktree: root, gitdir: join(temporary, "snapshot") });
  const h = harness({ model: new ScriptedModel(script), tools: [writeFileTool(root)], checkpoints: { snapshot } });
  const changes = h.engine.changes;
  if (!changes) throw new Error("change review unavailable");
  return {
    h,
    snapshot,
    changes,
    read: (file = "a.txt") => readFileSync(join(root, file), "utf8"),
    manual: (content: string) => writeFileSync(join(root, "a.txt"), content),
    async run(prompt: string) {
      const result = h.engine.turns.submit(h.sessionId, { prompt });
      if (!result.ok) throw new Error(result.error.message);
      await h.engine.turns.whenIdle();
      return result.value.id;
    },
  };
}

describe("review preserves edits made after the reviewed turn (FT3)", () => {
  it("refuses all selected files before rewriting any when one file has later edits", async () => {
    const s = setup([[write("a.txt", firstEdit), write("b.txt", "agent edit\n"), toolCalls], [text("done"), stop]]);
    const turn = await s.run("edit two files");
    s.manual(firstEdit.replace("line 25\n", "manual edit\n"));
    expect(await s.changes.rejectAll(s.h.sessionId, turn)).toMatchObject({ ok: false, error: { kind: "conflict" } });
    expect(s.read()).toBe(firstEdit.replace("line 25\n", "manual edit\n"));
    expect(s.read("b.txt")).toBe("agent edit\n");
    expect(s.h.store.hunkDecisions(turn)).toEqual([]);
  });

  it("refuses rejection when the process-local post-edit baseline is unavailable", async () => {
    const s = setup([[write("a.txt", firstEdit), toolCalls], [text("done"), stop]]);
    const turn = await s.run("first");
    const reopened = new ChangeReview({ turns: s.h.store, sessions: createSessionStore(s.h.db), events: s.h.engine.events, clock: Date.now, checkpoints: { snapshot: s.snapshot } });
    reopened.attach(s.h.engine.turns.reviewHost);
    expect(await reopened.rejectAll(s.h.sessionId, turn)).toMatchObject({ ok: false, error: { kind: "conflict" } });
    expect(s.read()).toBe(firstEdit);
    expect((await reopened.acceptAll(s.h.sessionId, turn)).ok).toBe(true);
    expect(s.read()).toBe(firstEdit);
  });

  it.each([
    { name: "disjoint lines in the same file", file: "a.txt", content: firstEdit.replace("line 25\n", "second turn\n") },
    { name: "overlapping lines in the same file", file: "a.txt", content: firstEdit.replace("first turn\n", "second turn\n") },
  ])("refuses rejecting an older turn after $name", async ({ file, content }) => {
    const s = setup([[write("a.txt", firstEdit), toolCalls], [text("first"), stop], [write(file, content), toolCalls], [text("second"), stop]]);
    const first = await s.run("first");
    const second = await s.run("second");
    expect(await s.changes.rejectAll(s.h.sessionId, first)).toMatchObject({ ok: false, error: { kind: "conflict" } });
    expect(s.read()).toBe(content);
    expect(s.h.store.hunkDecisions(first)).toEqual([]);
    expect((await s.changes.rejectAll(s.h.sessionId, second)).ok).toBe(true);
    expect(s.read()).toBe(firstEdit);
  });

  it("rejects an older turn when the later turn edited a different file", async () => {
    const s = setup([[write("a.txt", firstEdit), toolCalls], [text("first"), stop], [write("b.txt", "second turn\n"), toolCalls], [text("second"), stop]]);
    const first = await s.run("first");
    await s.run("second");
    expect((await s.changes.rejectAll(s.h.sessionId, first)).ok).toBe(true);
    expect(s.read()).toBe(original);
    expect(s.read("b.txt")).toBe("second turn\n");
  });

  it.each([
    { name: "unrelated manual lines", content: firstEdit.replace("line 25\n", "manual edit\n") },
    { name: "overlapping manual lines", content: firstEdit.replace("first turn\n", "manual edit\n") },
  ])("refuses reject-all after $name even without opening the diff first", async ({ content }) => {
    const s = setup([[write("a.txt", firstEdit), toolCalls], [text("done"), stop]]);
    const turn = await s.run("first");
    s.manual(content);
    expect(await s.changes.rejectAll(s.h.sessionId, turn)).toMatchObject({ ok: false, error: { kind: "conflict" } });
    expect(s.read()).toBe(content);
    expect(s.h.store.hunkDecisions(turn)).toEqual([]);
  });

  it("refuses rejecting a freshly displayed manual hunk", async () => {
    const s = setup([[write("a.txt", firstEdit), toolCalls], [text("done"), stop]]);
    const turn = await s.run("first");
    s.manual(firstEdit.replace("line 25\n", "manual edit\n"));
    const view = await s.changes.turnChanges(s.h.sessionId, turn);
    if (!view.ok) throw new Error(view.error.message);
    const manual = view.value.files.flatMap((file) => file.hunks).at(-1);
    if (!manual) throw new Error("manual hunk missing");
    expect(await s.changes.rejectHunk(s.h.sessionId, turn, manual.id)).toMatchObject({ ok: false, error: { kind: "conflict" } });
    expect(s.read()).toBe(firstEdit.replace("line 25\n", "manual edit\n"));
  });

  it("continues rejecting the recent turn after an earlier hunk rejection", async () => {
    const edited = firstEdit.replace("line 25\n", "another edit\n");
    const s = setup([[write("a.txt", edited), toolCalls], [text("done"), stop]]);
    const turn = await s.run("first");
    const view = await s.changes.turnChanges(s.h.sessionId, turn);
    if (!view.ok) throw new Error(view.error.message);
    const hunk = view.value.files[0]?.hunks[0];
    if (!hunk) throw new Error("agent hunk missing");
    expect((await s.changes.rejectHunk(s.h.sessionId, turn, hunk.id)).ok).toBe(true);
    expect(s.read()).toBe(original.replace("line 25\n", "another edit\n"));
    expect((await s.changes.rejectAll(s.h.sessionId, turn)).ok).toBe(true);
    expect(s.read()).toBe(original);
  });
});
it('exposes a sampling identity only while the exact tool-owned output and original review base remain intact', async () => {
  const s = setup([[write('a.txt', firstEdit), toolCalls], [text('done'), stop], [write('a.txt', firstEdit.replace('first turn\n', 'other session repair\n')), toolCalls], [text('repaired'), stop]]);
  try {
    const turn = await s.run('first');
    expect(s.changes.sourceOutputIdentity(s.h.sessionId, turn)).toMatch(/^[a-f0-9]{64}$/);
    const other = s.h.engine.createSession({ title: 'Other writer', mode: 'autopilot' }); if (!other.ok) throw new Error(other.error.message);
    const submitted = s.h.engine.turns.submit(other.value.id, { prompt: 'Repair same file' }); if (!submitted.ok) throw new Error(submitted.error.message);
    await s.h.engine.turns.whenIdle();
    expect(s.changes.sourceOutputIdentity(s.h.sessionId, turn)).toBeNull();
  } finally { await s.h.engine.close(); s.h.db.close(); }
});
it('does not use a partially accepted review base or a reopened process as original sampling evidence', async () => {
  const edited = firstEdit.replace('line 25\n', 'second hunk\n'), s = setup([[write('a.txt', edited), toolCalls], [text('done'), stop]]);
  try {
    const turn = await s.run('edit');
    expect(s.changes.sourceOutputIdentity(s.h.sessionId, turn)).toBeTruthy();
    const reopened = new ChangeReview({ turns: s.h.store, sessions: createSessionStore(s.h.db), events: s.h.engine.events, clock: Date.now, checkpoints: { snapshot: s.snapshot } }); reopened.attach(s.h.engine.turns.reviewHost);
    expect(reopened.sourceOutputIdentity(s.h.sessionId, turn)).toBeNull();
    const view = await s.changes.turnChanges(s.h.sessionId, turn); if (!view.ok) throw new Error(view.error.message);
    expect((await s.changes.acceptHunk(s.h.sessionId, turn, view.value.files[0]!.hunks[0]!.id)).ok).toBe(true);
    expect(s.changes.sourceOutputIdentity(s.h.sessionId, turn)).toBeNull();
  } finally { await s.h.engine.close(); s.h.db.close(); }
});
it('returns a sample diff only when every computed output matches the tool-owned fingerprint', async () => {
  const s = setup([[write('a.txt', firstEdit), toolCalls], [text('done'), stop]]);
  try {
    const turn = await s.run('edit');
    expect(await s.changes.samplingChanges(s.h.sessionId, turn)).toMatchObject({ ok: true, value: { identity: expect.stringMatching(/^[a-f0-9]{64}$/), changes: { files: [{ path: 'a.txt' }] } } });
    s.manual('unattributed replacement\n');
    expect(await s.changes.samplingChanges(s.h.sessionId, turn)).toMatchObject({ ok: false, error: { kind: 'conflict' } });
  } finally { await s.h.engine.close(); s.h.db.close(); }
});
