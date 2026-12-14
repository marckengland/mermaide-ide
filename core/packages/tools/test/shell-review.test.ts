// Watcher events feed review (task 3.5's deferred item): a file a shell command changes shows up
// in the turn's review like a `write` does. The real engine on SQLite, real shadow-git
// checkpoints, the real shell tool in a PTY, and the real @parcel/watcher.
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Engine, type ModelEvent, type ModelRequest } from "@mermaide/engine";
import { environmentLookup, floorContext, SecretReferences } from "@mermaide/policy";
import { profileFromFloors, Sandbox } from "@mermaide/sandbox";
import { Snapshot } from "@mermaide/snapshot";
import { createSessionStore, createTurnStore, migrate, openDatabase } from "@mermaide/storage";
import { afterEach, describe, expect, it } from "vitest";
import { ROSETTA, ROSETTA_WATCHER } from "../../sandbox/test/support/rosetta.ts";
import { FileWatcher, shellTool, Workspace } from "../src/index.ts";
import { cleanup, tempDir } from "./support.ts";

afterEach(cleanup);

/** A model that runs one shell command, then answers. */
function scripted(command: string) {
  const steps: ModelEvent[][] = [
    [{ type: "tool-call", callId: "c1", name: "shell", args: { command } }, { type: "finish", reason: "tool-calls" }],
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
