// Task 3.3: attention cards and parallel sessions end to end (R2.5, R2.12). A real Core runs the
// agent's `question` tool against a fake model; two chat views (the sidebar and the editor tab)
// mirror the host store. A card answered in one view leaves both, a second answer is idempotent
// or a conflict, and a card of a session that isn't shown can be answered without opening it.
import { Session, type Attention, type SessionId } from "@mermaide/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { openView, startCore, until, type Cleanup, type View } from "./support/live-core.ts";

const cleanups: Cleanup[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const QUESTION = { question: "Tabs or spaces?", options: [{ label: "Tabs" }, { label: "Spaces" }] };
const cards = (view: View): readonly Attention[] => view.mirror.store.getState().chat.attention;
const sessionStatus = (view: View, id: string) => view.mirror.store.getState().chat.sessions.find((session) => session.id === id)?.status;

describe("attention cards across chat views", () => {
  it("show a question in both views; answering it in one resolves it in both, once", async () => {
    const core = await startCore(cleanups, { replies: [{ pieces: ["Let me ask."], toolCalls: [{ id: "call_q", name: "question", args: QUESTION }] }, { pieces: ["Tabs it is."] }] });
    const sidebar = openView(cleanups, core.bridge.relay, core.sync);
    const editor = openView(cleanups, core.bridge.relay, core.sync);
    await until(() => sidebar.mirror.store.getState().synced && editor.mirror.store.getState().synced, "both views to sync");
    const sent = await sidebar.host.chatCall({ type: "chat.send", sessionId: null, text: "Format the file", references: [], images: [], mode: "queue" });
    expect(sent.ok).toBe(true);
    await until(() => cards(sidebar).length === 1 && cards(editor).length === 1, "the card in both views");
    const [card] = cards(editor);
    if (!card) throw new Error("no card");
    expect(card).toMatchObject({ kind: "question", status: "pending", summary: "Tabs or spaces?", options: [{ id: "o1", label: "Tabs" }, { id: "o2", label: "Spaces" }] });
    await until(() => sessionStatus(sidebar, card.sessionId) === "awaiting_user" && sessionStatus(editor, card.sessionId) === "awaiting_user", "the session to wait on the user in both views");

    // The editor tab answers; the sidebar's copy goes away too.
    const answered = await editor.host.chatCall({ type: "chat.answerAttention", attentionId: card.id, answer: { optionId: "o1" } });
    expect(answered).toMatchObject({ ok: true, value: { id: card.id, status: "answered", answer: { optionId: "o1", text: null } } });
    await until(() => cards(sidebar).length === 0 && cards(editor).length === 0, "the card to leave both views");
    // The same answer again (a double click, another surface) is fine; a different one is refused.
    expect(await sidebar.host.chatCall({ type: "chat.answerAttention", attentionId: card.id, answer: { optionId: "o1" } })).toMatchObject({ ok: true, value: { status: "answered" } });
    expect(await sidebar.host.chatCall({ type: "chat.answerAttention", attentionId: card.id, answer: { optionId: "o2" } })).toMatchObject({ ok: false, error: { status: 409 } });

    await until(() => sessionStatus(sidebar, card.sessionId) === "completed" && sessionStatus(editor, card.sessionId) === "completed", "the session to complete in both views");
    expect(core.chat.state.attention).toEqual([]);
    // The answer reached the model as the question's result.
    const second = JSON.stringify(core.bodies[1]);
    expect(second).toContain('The user chose \\"Tabs\\".');
    await until(() => JSON.stringify(sidebar.mirror.store.getState().chat.attention) === JSON.stringify(editor.mirror.store.getState().chat.attention), "the views to agree");
  }, 60_000);

  it("run sessions in parallel with their own status, and answer another session's card without opening it", async () => {
    const core = await startCore(cleanups, {
      replies: [{ pieces: ["Checking."], toolCalls: [{ id: "call_q", name: "question", args: { question: "Which branch?" } }] }, { pieces: ["Answer for the second session."] }, { pieces: ["On main, then."] }],
    });
    const view = openView(cleanups, core.bridge.relay, core.sync);
    await until(() => view.mirror.store.getState().synced, "the view to sync");
    const create = async (title: string): Promise<SessionId> => {
      const created = await core.bridge.call("createSession", { body: { title } });
      if (!created.ok) throw new Error(created.error.message);
      return Session.parse(created.value).id;
    };
    const asking = await create("Release");
    const other = await create("Docs");
    expect((await core.bridge.call("createTurn", { params: { id: asking }, body: { prompt: "Cut the release" } })).ok).toBe(true);
    await until(() => cards(view).length === 1 && sessionStatus(view, asking) === "awaiting_user", "the first session to wait on the user");
    // The user moves to the other session and runs a turn there while the first one waits.
    view.select(other);
    await until(() => view.mirror.store.getState().chat.activeSessionId === other, "the other session to show");
    expect((await core.bridge.call("createTurn", { params: { id: other }, body: { prompt: "Fix the docs" } })).ok).toBe(true);
    await until(() => sessionStatus(view, other) === "completed", "the other session to complete");
    expect(sessionStatus(view, asking)).toBe("awaiting_user");

    // The first session's card is in this view, and is answered with text, from here.
    const [card] = cards(view);
    expect(card).toMatchObject({ kind: "question", sessionId: asking, allowText: true, options: [] });
    if (!card) throw new Error("no card");
    expect(await view.host.chatCall({ type: "chat.answerAttention", attentionId: card.id, answer: { text: "main" } })).toMatchObject({ ok: true });
    await until(() => sessionStatus(view, asking) === "completed", "the first session to complete");
    expect(view.mirror.store.getState().chat.activeSessionId).toBe(other);
    expect(cards(view)).toEqual([]);
  }, 60_000);
});
