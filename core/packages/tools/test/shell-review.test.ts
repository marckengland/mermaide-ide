// Watcher events feed review (task 3.5's deferred item): a file a shell command changes shows up
// in the turn's review like a `write` does. The real engine on SQLite, real shadow-git
// checkpoints, the real shell tool in a PTY, and the real @parcel/watcher.
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Engine, type ModelEvent, type ModelRequest } from "@mermaide/engine";
import { environmentLookup, floorContext, SecretReferences } from "@mermaide/policy";
import { profileFromFloors, Sandbox } from "@mermaide/sandbox";
import { Snapshot } from "@mermaide/snapshot";
import { createSessionStore, createTurnStore, migrate, openDatabase } from "@mermaide/storage";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ROSETTA, ROSETTA_WATCHER } from "../../sandbox/test/support/rosetta.ts";
import { FileWatcher, shellTool, Workspace } from "../src/index.ts";
import { cleanup, tempDir } from "./support.ts";

afterEach(cleanup);

/** A model that queues the shell calls in a single step, then answers. */
function scripted(...commands: string[]) {
  const steps: ModelEvent[][] = [
    [...commands.map((command, i): ModelEvent => ({ type: "tool-call", callId: `c${i + 1}`, name: "shell", args: { command } })), { type: "finish", reason: "tool-calls" }],
    [{ type: "text-delta", text: "Done." }, { type: "finish", reason: "stop" }],
  ];
  return {
    stream(_request: ModelRequest) {
      const events = steps.shift() ?? [];
      return (async function* () {
        for (const event of events) yield event;
      })();
    },
  };
}

// Windows has no /bin/sh: skipped there.
describe.skipIf(process.platform === "win32")("shell edits in review", () => {
  async function fixture(events: string[], ...commands: string[]) {
    const root = tempDir();
    const ws = join(root, "ws");
    mkdirSync(ws);
    mkdirSync(join(root, "tmp"));
    writeFileSync(join(ws, "a.txt"), "before\n");
    writeFileSync(join(ws, "old name.txt"), "move me\n");
    const floors = floorContext({ workspace: ws, tempDirs: [join(root, "tmp")], git: { defaultBranches: () => ["main"], currentBranch: () => null } });
    const shell = shellTool({
      workspace: new Workspace(ws),
      sandbox: await Sandbox.detect(),
      profile: () => profileFromFloors(floors, { toolCaches: false }),
      secrets: new SecretReferences({ lookups: [] }),
      watcher: { open: async () => ({ finish: async () => events, cancel() {} }) },
      canReportEdit: (file) => file !== join(ws, "new name.txt"),
      shell: "/bin/sh",
      env: { PATH: process.env.PATH },
    });
    const db = openDatabase(":memory:");
    migrate(db);
    const turns = createTurnStore(db);
    const snapshot = new Snapshot({ worktree: ws, gitdir: join(root, "data", "snapshot") });
    const model = scripted(...commands);
    const stream = vi.spyOn(model, "stream");
    const engine = new Engine({
      sessions: createSessionStore(db), turns, tools: [shell],
      model, checkpoints: { snapshot },
    });
    return {
      ws, snapshot, turns, engine, stream,
      async run() {
        const session = engine.createSession({ mode: "supervised" });
        if (!session.ok) throw new Error(session.error.message);
        const turn = engine.turns.submit(session.value.id, { prompt: "run the shell step" });
        if (!turn.ok) throw new Error(turn.error.message);
        await engine.turns.whenIdle();
        return turn.value.id;
      },
      async close() {
        await engine.close();
        db.close();
      },
    };
  }

  it.each([{ events: [] }, { events: ["a.txt", "a.txt"] }])("recovers missing shell edits with watcher batch $events", async ({ events }) => {
    const { ws, turns, engine, run, close } = await fixture(events, "echo after > a.txt && mv 'old name.txt' 'new name.txt' && exit 7");
    try {
      const id = await run();
      expect(readFileSync(join(ws, "a.txt"), "utf8")).toBe("after\n");
      expect(engine.turns.get(id)).toMatchObject({ ok: true, value: { state: "awaiting_review" } });
      const files = ["a.txt", "new name.txt", "old name.txt"];
      const calls = turns.toolCallsForTurn(id);
      expect(calls).toMatchObject([{ status: "failed", editedFiles: files }]);
      expect(calls[0]?.output).toContain("Changed files: a.txt, old name.txt");
      expect(calls[0]?.output).not.toContain("new name.txt");
      const cards = engine.turns.listAttention({});
      if (!cards.ok || !cards.value[0]) throw new Error("Missing review card");
      expect(cards.value).toMatchObject([{ kind: "review", detail: { files } }]);
      expect(await engine.turns.answerAttention(cards.value[0].id, { optionId: "reject" })).toMatchObject({ ok: true });
      expect(readFileSync(join(ws, "a.txt"), "utf8")).toBe("before\n");
      expect(readFileSync(join(ws, "old name.txt"), "utf8")).toBe("move me\n");
      expect(existsSync(join(ws, "new name.txt"))).toBe(false);
    } finally {
      await close();
    }
  });

  it("does not attribute a previous shell's edits to a later read-only command", async () => {
    const { turns, run, close } = await fixture([], "echo after > a.txt", "cat a.txt");
    try {
      const id = await run();
      expect(turns.toolCallsForTurn(id).map((call) => call.editedFiles)).toEqual([["a.txt"], []]);
    } finally {
      await close();
    }
  });

  it("refuses to undo a recovered shell edit over a later manual change", async () => {
    const { ws, engine, run, close } = await fixture([], "echo after > a.txt");
    try {
      const id = await run();
      const cards = engine.turns.listAttention({});
      if (!cards.ok || !cards.value[0]) throw new Error("Missing review card");
      writeFileSync(join(ws, "a.txt"), "my later edit\n");
      expect(await engine.turns.answerAttention(cards.value[0].id, { optionId: "reject" })).toMatchObject({ ok: false, error: { kind: "conflict" } });
      expect(engine.turns.get(id)).toMatchObject({ ok: true, value: { state: "awaiting_review" } });
      expect(readFileSync(join(ws, "a.txt"), "utf8")).toBe("my later edit\n");
    } finally {
      await close();
    }
  });

  it("keeps watcher-only edits outside the snapshot alongside recovered paths", async () => {
    const { ws, turns, run, close } = await fixture(["ignored.txt"], "echo changed > ignored.txt && echo after > a.txt");
    try {
      writeFileSync(join(ws, ".gitignore"), "ignored.txt\n");
      const id = await run();
      expect(turns.toolCallsForTurn(id)).toMatchObject([{ editedFiles: ["a.txt", "ignored.txt"] }]);
    } finally {
      await close();
    }
  });

  it.runIf(process.platform === "darwin")("tracks standalone shell changes without FSEvents, skipping ignored folders and symlink targets", async () => {
    const root = tempDir();
    const outside = tempDir();
    mkdirSync(join(root, "node_modules"));
    symlinkSync(outside, join(root, "link"));
    writeFileSync(join(root, "old"), "original");
    const watcher = new FileWatcher({ root });
    vi.spyOn(watcher, "start").mockResolvedValue(false);
    try {
      const window = await watcher.open({ standaloneShell: true });
      renameSync(join(root, "old"), join(root, "new"));
      writeFileSync(join(root, "node_modules", "dependency"), "ignored");
      writeFileSync(join(outside, "other"), "outside");
      expect(await window.finish()).toEqual(["new", "old"]);
    } finally {
      await watcher.close();
    }
  });

  it.each(["before", "after"])("stops the step when the %s-command snapshot fails", async (phase) => {
    const { ws, turns, snapshot, engine, stream, run, close } = await fixture(["a.txt"], "echo after > a.txt", "echo unexpected > later.txt");
    try {
      const failure = new Error("private git diagnostic");
      if (phase === "before") {
        const track = snapshot.track.bind(snapshot);
        vi.spyOn(snapshot, "track").mockImplementation((options) => options?.strict ? Promise.reject(failure) : track(options));
      } else {
        vi.spyOn(snapshot, "changedPaths").mockRejectedValueOnce(failure);
      }
      const id = await run();
      expect(engine.turns.get(id)).toMatchObject({ ok: true, value: { state: "failed", error: expect.stringContaining("couldn't verify shell edits") } });
      expect(stream).toHaveBeenCalledTimes(1);
      expect(readFileSync(join(ws, "a.txt"), "utf8")).toBe(phase === "before" ? "before\n" : "after\n");
      expect(existsSync(join(ws, "later.txt"))).toBe(false);
      const calls = turns.toolCallsForTurn(id);
      expect(calls).toMatchObject([
        { status: "failed", editedFiles: phase === "before" ? [] : ["a.txt"], output: expect.stringContaining(phase === "before" ? "Not run" : "comparison failed") },
        { status: "failed", output: expect.stringContaining("Not run") },
      ]);
      expect(JSON.stringify(calls)).not.toContain(failure.message);
    } finally {
      await close();
    }
  });

  it("sends a Supervised turn whose shell command changed files to review, with their diff", async ({ skip }) => {
    skip(ROSETTA, ROSETTA_WATCHER);
    const root = tempDir();
    const ws = join(root, "ws");
    mkdirSync(join(ws, "src"), { recursive: true });
    writeFileSync(join(ws, "src", "a.txt"), "one\ntwo\n");
    mkdirSync(join(root, "tmp"));
    const watcher = new FileWatcher({ root: realpathSync(ws), quietMs: 300 });
    const floors = floorContext({ workspace: ws, tempDirs: [join(root, "tmp")], git: { defaultBranches: () => ["main"], currentBranch: () => null } });
    const shell = shellTool({ workspace: new Workspace(ws), sandbox: await Sandbox.detect(), profile: () => profileFromFloors(floors, { toolCaches: false }), secrets: new SecretReferences({ lookups: [environmentLookup({})] }), watcher, shell: "/bin/sh", env: { PATH: process.env.PATH } });
    const db = openDatabase(":memory:");
    migrate(db);
    const engine = new Engine({
      sessions: createSessionStore(db),
      turns: createTurnStore(db),
      model: scripted("printf 'one\\nTWO\\n' > src/a.txt && echo fresh > src/b.txt"),
      tools: [shell],
      checkpoints: { snapshot: new Snapshot({ worktree: ws, gitdir: join(root, "data", "snapshot") }) },
    });
    try {
      const session = engine.createSession({ mode: "supervised" });
      if (!session.ok) throw new Error(session.error.message);
      const turn = engine.turns.submit(session.value.id, { prompt: "change the files" });
      if (!turn.ok) throw new Error(turn.error.message);
      await engine.turns.whenIdle();
      expect(readFileSync(join(ws, "src", "a.txt"), "utf8")).toBe("one\nTWO\n");
      expect(engine.turns.get(turn.value.id)).toMatchObject({ ok: true, value: { state: "awaiting_review" } });
      expect(engine.turns.editedFiles(turn.value.id)).toEqual(["src/a.txt", "src/b.txt"]);
      const attention = engine.turns.listAttention({});
      expect(attention.ok && attention.value.map((card) => [card.kind, card.detail])).toEqual([["review", { files: ["src/a.txt", "src/b.txt"] }]]);
      const changes = await engine.changes?.turnChanges(session.value.id, turn.value.id);
      expect(changes?.ok).toBe(true);
      if (!changes?.ok) return;
      expect(changes.value.files.map((file) => [file.path, file.status, file.additions, file.deletions])).toEqual([
        ["src/a.txt", "modified", 1, 1],
        ["src/b.txt", "added", 1, 0],
      ]);
    } finally {
      await engine.close();
      await watcher.close();
      db.close();
    }
  });
});
