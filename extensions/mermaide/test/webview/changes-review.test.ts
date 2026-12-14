// Task 3.5 end to end below the UI: a real Core (with checkpoints and the test `write` tool) and
// a fake model make an agent edit; the Changes model lists its hunks, rejects one (the Core
// reverse-applies it on disk), accepts the other, and "Restore to here" from the chat puts the
// file back and hides the turn in every chat view, then Undo restore brings both back.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { TurnId } from "@mermaide/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { anchorLine, ChangesModel, markedLines } from "../../src/changes/model.ts";
import { openView, startCore, until, type Cleanup } from "./support/live-core.ts";

const cleanups: Cleanup[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const ORIGINAL = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`).join("\n") + "\n";
const EDITED = ORIGINAL.replace("line 2\n", "line 2 by the agent\n").replace("line 25\n", "line 25 by the agent\nline 25b\n");

describe("the Changes model and Restore to here, against a live Core", () => {
  it("reviews an agent edit hunk by hunk, then restores to before it and undoes that", async () => {
    const core = await startCore(cleanups, {
      // The Core's write tool goes through the permission policy (task 3.6): this workspace allows it.
      files: { "src/demo.txt": ORIGINAL, ".mermaide/permissions.yaml": "version: 1\nrules:\n  - { kind: write, pattern: 'src/**', decision: allow }\n" },
      replies: [{ pieces: ["Editing."], toolCalls: [{ id: "call_w", name: "write", args: { path: "src/demo.txt", content: EDITED } }] }, { pieces: ["Edited the file."] }],
    });
    const file = join(core.workspace, "src", "demo.txt");
    const view = openView(cleanups, core.bridge.relay, core.sync);
    await until(() => view.mirror.store.getState().synced, "the view to sync");
    const changes = new ChangesModel({ call: (route, request) => core.bridge.call(route, request) });
    cleanups.push(() => changes.dispose());
    core.bridge.onEvent((event) => changes.handle(event));
    const sent = await view.host.chatCall({ type: "chat.send", sessionId: null, text: "Edit the demo file", references: [], images: [], mode: "queue" });
    expect(sent.ok).toBe(true);
    const sessionId = core.chat.state.activeSessionId;
    if (!sessionId) throw new Error("no session");
    changes.setSession(sessionId);
    await until(() => changes.turns[0]?.pending === 2, "the edit's two hunks in the Changes model");
    expect(readFileSync(file, "utf8")).toBe(EDITED);

    const turn = changes.turns[0];
    if (!turn) throw new Error("no turn");
    expect(turn.files.map((entry) => [entry.path, entry.status, entry.additions, entry.deletions])).toEqual([["src/demo.txt", "modified", 3, 2]]);
    const [first, second] = changes.hunksFor("src/demo.txt");
    if (!first || !second) throw new Error("expected two hunks");
    expect(markedLines(first.hunk)).toEqual([1]);
    expect(anchorLine(second.hunk)).toBe(24);
    expect(changes.hunkAt("src/demo.txt", 25)?.hunk.id).toBe(second.hunk.id);
    expect(changes.hunkAt("src/demo.txt", 10)).toBeUndefined();
    expect(changes.marked.get("src/demo.txt")).toEqual([1, 24, 25]);
    // The diff editor's left side is the checkpoint.
    expect(await changes.snapshot(sessionId, turn.turnId, "src/demo.txt")).toMatchObject({ ok: true, value: { content: ORIGINAL } });

    // Reject the second hunk: the Core applies its reverse to the file.
    expect(await changes.decide(second, "reject")).toMatchObject({ ok: true, value: { pending: 1 } });
    expect(readFileSync(file, "utf8")).toBe(ORIGINAL.replace("line 2\n", "line 2 by the agent\n"));
    expect(changes.hunksFor("src/demo.txt").map((ref) => ref.hunk.id)).toEqual([first.hunk.id]);
    // Deciding a hunk that's gone the other way is refused.
    expect(await changes.decide(second, "accept")).toMatchObject({ ok: false, error: { status: 409 } });
    expect(await changes.decide(first, "accept")).toMatchObject({ ok: true, value: { pending: 0 } });
    expect(changes.marked.size).toBe(0);

    // Restore to here: the file goes back to before the turn, and the turn leaves the chat.
    const restored = await view.host.chatCall({ type: "chat.revert", sessionId, turnId: TurnId.parse(turn.turnId) });
    expect(restored).toMatchObject({ ok: true, value: { revert: { turnId: turn.turnId, files: ["src/demo.txt"] } } });
    expect(readFileSync(file, "utf8")).toBe(ORIGINAL);
    await until(() => view.mirror.store.getState().chat.messages.length === 0, "the restored turn to leave the chat view");
    expect(view.mirror.store.getState().chat.sessions.find((session) => session.id === sessionId)?.revert).toEqual({ turnId: turn.turnId, files: ["src/demo.txt"] });
    await until(() => changes.turns.length === 0, "the restored turn to leave the Changes model");

    // Undo restore: the file and the turn come back.
    expect(await view.host.chatCall({ type: "chat.unrevert", sessionId })).toMatchObject({ ok: true, value: { revert: null } });
    expect(readFileSync(file, "utf8")).toBe(ORIGINAL.replace("line 2\n", "line 2 by the agent\n"));
    await until(() => view.mirror.store.getState().chat.messages.length === 2, "the turn to come back to the chat view");
    await until(() => changes.turns.length === 1, "the turn to come back to the Changes model");
  }, 60_000);
});
