// Task 3.2 end to end: the composer and session controls of the real chat webview code, through
// the real relay, ChatSync, chat store, and composer, against a real Core process and a fake
// model server. Covers queue and steer while a turn runs (R2.9), references and images (R2.6),
// the model, effort, and agent pickers with the remembered choice (R2.10, R9.3), thinking, and
// rename, pin, search, and export (R2.11). The VS Code dialogs and workspace reads are the
// composer's ports; ReferenceResolver itself is checked in the built app.
import { Session, SessionSearchResult, Turn, type ChatSelection, type ReferencePart, type SessionExport, type SessionId } from "@mermaide/protocol";
import { afterEach, describe, expect, it } from "vitest";
import type { SendOutcome } from "../../src/chat/composer.ts";
import { ChatStore } from "../../src/chat/store.ts";
import { openView, startCore, until, type Cleanup, type View } from "./support/live-core.ts";

const cleanups: Cleanup[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

async function send(view: View, message: { readonly sessionId: SessionId | null; readonly text: string; readonly mode?: "queue" | "steer" | "auto"; readonly references?: { kind: "problems"; label: string; source: string }[]; readonly images?: typeof IMAGE[] }): Promise<SendOutcome> {
  const result = await view.host.chatCall({ type: "chat.send", sessionId: message.sessionId, text: message.text, references: message.references ?? [], images: message.images ?? [], mode: message.mode ?? "queue" });
  if (!result.ok) throw new Error(result.error.message);
  return result.value as SendOutcome;
}
const IMAGE = { type: "image", name: "shot.png", mediaType: "image/png", data: PNG } as const;

const sameAsHost = (views: readonly View[], chat: ChatStore) => {
  const { rev: _rev, ...host } = chat.state;
  return views.every((view) => {
    const { rev: _viewRev, ...shown } = view.mirror.store.getState().chat;
    return JSON.stringify(shown) === JSON.stringify(host);
  });
};

/** The text of the last user message the model got in `body` (Chat Completions format). */
const lastUserText = (body: unknown): string => {
  const messages = typeof body === "object" && body !== null && "messages" in body && Array.isArray(body.messages) ? body.messages : [];
  const users = messages.filter((message: unknown) => typeof message === "object" && message !== null && "role" in message && message.role === "user");
  return JSON.stringify(users.at(-1) ?? null);
};

describe("composer and session controls (task 3.2)", () => {
  it("starts a session, queues a message while a turn runs, and steers the running turn at its next boundary", async () => {
    const live = await startCore(cleanups, { replies: [{ pieces: ["Step one", " of the plan", ", then", " step two."], pauseMs: 120 }, { pieces: ["Plan, with the changelog."] }, { pieces: ["Tagged."] }] });
    const sidebar = openView(cleanups, live.bridge.relay, live.sync);
    const editor = openView(cleanups, live.bridge.relay, live.sync);
    await until(() => sidebar.mirror.store.getState().synced && editor.mirror.store.getState().synced, "both views to sync");

    const first = await send(sidebar, { sessionId: null, text: "Plan the release" });
    expect(first).toMatchObject({ kind: "queued", fellBack: false });
    const { sessionId } = first;
    await until(() => live.chat.state.activeSessionId === sessionId && live.chat.state.messages.some((message) => message.role === "assistant" && message.parts.some((part) => part.type === "text")), "the reply to start streaming");

    await until(() => editor.mirror.store.getState().chat.activeSessionId === sessionId && sidebar.mirror.store.getState().chat.activeSessionId === sessionId, "the new session to reach both views");
    expect(sidebar.mirror.store.getState().composerRevision).toBe(0);
    expect(editor.mirror.store.getState().composerRevision).toBe(1);

    // From the other view: steer the running turn, then queue a follow-up.
    expect(await send(editor, { sessionId, text: "Mention the changelog", mode: "steer" })).toMatchObject({ kind: "steered", sessionId });
    const queued = await send(editor, { sessionId, text: "Then tag it" });
    expect(queued).toMatchObject({ kind: "queued", fellBack: false });
    await until(() => live.chat.state.messages.filter((message) => message.role === "assistant" && message.state === "completed").length === 2, "both turns to complete", 30_000);
    await until(() => sameAsHost([sidebar, editor], live.chat), "both views to match the host");

    // The steering message reached the model in the same turn, right after its answer.
    expect(live.bodies).toHaveLength(3);
    expect(lastUserText(live.bodies[1])).toContain("Mention the changelog");
    expect(lastUserText(live.bodies[2])).toContain("Then tag it");
    const [prompt, reply, nextPrompt] = live.chat.state.messages;
    expect(prompt?.parts).toEqual([{ type: "text", text: "Plan the release" }]);
    expect(reply?.parts).toEqual([
      { type: "text", text: "Step one of the plan, then step two." },
      { type: "steer", steerId: expect.stringMatching(/^stq_/), text: "Mention the changelog", status: "injected" },
      { type: "text", text: "Plan, with the changelog." },
    ]);
    expect(nextPrompt?.parts).toEqual([{ type: "text", text: "Then tag it" }]);

    // With nothing running, a steer becomes the next turn.
    expect(await send(sidebar, { sessionId, text: "Anything else?", mode: "steer" })).toMatchObject({ kind: "queued", fellBack: true });
    await until(() => live.chat.state.messages.filter((message) => message.state === "completed").length === 3, "the fallback turn to complete");
  }, 90_000);

  it("sends references and images with the prompt, shows the thinking, and rebuilds replies from the Core in a new window", async () => {
    const resolved: string[] = [];
    const live = await startCore(cleanups, {
      replies: [{ reasoning: ["Two warnings", " in main.ts."], pieces: ["Fix the unused import."] }],
      ports: {
        resolve: async (chips): Promise<ReferencePart[]> => {
          resolved.push(...chips.map((chip) => chip.label));
          return chips.map((chip) => ({ type: "reference", kind: chip.kind, label: chip.label, source: chip.source, paths: ["src/main.ts"], text: "src/main.ts:3:1 warning: 'fs' is declared but never used [ts 6133]" }));
        },
      },
    });
    const view = openView(cleanups, live.bridge.relay, live.sync);
    await until(() => view.mirror.store.getState().synced, "the view to sync");
    const sent = await send(view, { sessionId: null, text: "What are these?", references: [{ kind: "problems", label: "#Problems", source: "workspace" }], images: [IMAGE] });
    await until(() => live.chat.state.messages.some((message) => message.state === "completed"), "the turn to complete");
    expect(resolved).toEqual(["#Problems"]);

    const body = JSON.stringify(live.bodies[0]);
    expect(body).toContain('<reference kind=\\"problems\\" source=\\"workspace\\" label=\\"#Problems\\">');
    expect(body).toContain(`data:image/png;base64,${PNG}`);
    const turn = await live.bridge.call("getTurn", { params: { id: (live.chat.state.messages[0]?.turnId ?? "") } });
    expect(turn.ok && Turn.parse(turn.value)).toMatchObject({ references: [{ kind: "problems", label: "#Problems" }], images: [{ name: "shot.png", mediaType: "image/png", bytes: 70 }] });
    const expected = [
      [
        { type: "text", text: "What are these?" },
        { type: "reference", kind: "problems", label: "#Problems", source: "workspace" },
        { type: "image", name: "shot.png", mediaType: "image/png", bytes: 70 },
      ],
      [
        { type: "reasoning", text: "Two warnings in main.ts." },
        { type: "text", text: "Fix the unused import." },
      ],
    ];
    await until(() => JSON.stringify(live.chat.state.messages.map((message) => message.parts)) === JSON.stringify(expected), "the prompt's attachments and the thinking to show");

    // A new window's store has streamed nothing: it rebuilds the session from the Core's messages.
    const fresh = new ChatStore({ call: (route, request) => live.bridge.call(route, request) });
    await fresh.refresh();
    await fresh.select(sent.sessionId);
    expect(fresh.state.messages.map((message) => message.parts)).toEqual(expected);
  }, 90_000);

  it("picks the model, effort, and agent, remembers the choice for new sessions, and renames, pins, searches, and exports", async () => {
    const remembered: ChatSelection[] = [];
    const saved: SessionExport[] = [];
    const live = await startCore(cleanups, {
      replies: [{ pieces: ["Release notes drafted."] }],
      ports: { rememberDefaults: (defaults) => remembered.push(defaults), save: async (exported) => (saved.push(exported), "/tmp/export.md") },
    });
    const view = openView(cleanups, live.bridge.relay, live.sync);
    await until(() => view.mirror.store.getState().synced, "the view to sync");
    const update = (sessionId: SessionId | null, patch: Record<string, unknown>) => view.host.chatCall({ type: "chat.updateSession", sessionId, patch });

    // Before any session exists, picks set the defaults for new ones.
    expect(await update(null, { model: "fake/thinker", effort: "high", agent: "plan" })).toMatchObject({ ok: true, value: { model: "fake/thinker", effort: "high", agent: "plan" } });
    await until(() => view.mirror.store.getState().chat.defaults.agent === "plan", "the defaults to reach the view");
    const first = await send(view, { sessionId: null, text: "Draft the release notes" });
    const { sessionId } = first;
    await until(() => live.chat.state.messages.some((message) => message.state === "completed"), "the turn to complete");
    const created = await live.bridge.call("getSession", { params: { id: sessionId } });
    expect(created.ok && Session.parse(created.value)).toMatchObject({ model: "fake/thinker", effort: "high", agent: "plan", title: "Draft the release notes", titleSource: "auto" });
    expect(JSON.stringify(live.bodies[0])).toContain('"reasoning_effort":"high"');

    // An effort the model doesn't support is refused; a model without efforts drops the effort.
    expect(await update(sessionId, { effort: "max" })).toMatchObject({ ok: false, error: { status: 400, message: expect.stringContaining("supports low, high") } });
    expect(await update(sessionId, { model: "fake/model-1" })).toMatchObject({ ok: true, value: { model: "fake/model-1", effort: null } });
    expect(remembered.at(-1)).toEqual({ agent: "plan", model: "fake/model-1", effort: null, mode: "autopilot" });
    expect(live.chat.state.defaults).toEqual({ agent: "plan", model: "fake/model-1", effort: null, mode: "autopilot" });

    // Rename and pin show in the session list of every view.
    expect(await update(sessionId, { title: "Release notes" })).toMatchObject({ ok: true, value: { title: "Release notes", titleSource: "user" } });
    expect(await update(sessionId, { pinned: true })).toMatchObject({ ok: true, value: { pinned: true } });
    await until(() => view.mirror.store.getState().chat.sessions.some((session) => session.id === sessionId && session.title === "Release notes" && session.pinned), "the rename and pin to reach the view");

    const found = await view.host.call("searchSessions", { query: { q: "drafted" } }, SessionSearchResult);
    expect(found).toMatchObject({ ok: true, value: { results: [{ session: { id: sessionId, pinned: true }, match: { in: "message", role: "assistant", snippet: "Release notes drafted." } }] } });

    expect(await view.host.chatCall({ type: "chat.export", sessionId })).toEqual({ ok: true, value: "/tmp/export.md" });
    expect(saved[0]).toMatchObject({ mediaType: "text/markdown", filename: expect.stringMatching(/^mermaide-release-notes-\d{4}-\d{2}-\d{2}\.md$/) });
    expect(saved[0]?.content).toContain("# Release notes");
    expect(saved[0]?.content).toContain("Release notes drafted.");

    // A new session starts empty in every view; renaming it before it exists is refused.
    view.host.chat({ type: "chat.newSession" });
    await until(() => view.mirror.store.getState().chat.activeSessionId === null, "the new-session state to reach the view");
    expect(await update(null, { title: "x" })).toMatchObject({ ok: false, error: { status: 400 } });
  }, 90_000);
});


it("sends Auto through the shared host to Core and steers the actual owning session", async () => {
  const live = await startCore(cleanups, { replies: [
    { pieces: ["Working on release", " still working"], pauseMs: 800 },
    { pieces: ['{"answers":{"q0":{"selected":"1","probabilities":{"0":0.01,"1":0.99}}}}'], pauseMs: 0 },
    { pieces: ["Included the changelog."], pauseMs: 0 },
  ] });
  expect(await live.bridge.call("putDecisionSettings", { body: { point: "steer_or_queue", mode: "on", expectedRevision: 0 } })).toMatchObject({ ok: true });
  const view = openView(cleanups, live.bridge.relay, live.sync);
  await until(() => view.mirror.store.getState().synced, "the Auto view to sync");
  const first = await send(view, { sessionId: null, text: "Plan the release" });
  await until(() => live.chat.state.messages.some(message => message.role === "assistant" && message.parts.some(part => part.type === "text")), "the owning turn to stream");
  const pending = send(view, { sessionId: first.sessionId, text: "Include the changelog", mode: "auto" });
  const request = view.sent.at(-1);
  live.bridge.relay.receive(view.port, structuredClone(request));
  const auto = await pending;
  expect(auto).toMatchObject({ kind: "steered", sessionId: first.sessionId });
  await until(() => live.chat.state.messages.some(message => message.role === "assistant" && message.state === "completed"), "the steered turn to complete");
  expect(live.bodies).toHaveLength(3);
  expect(lastUserText(live.bodies[2])).toContain("Include the changelog");
  const exported = await live.bridge.call("exportSession", { params: { id: first.sessionId }, query: { format: "json" } });
  expect(exported.ok && JSON.stringify(exported.value)).toContain("Include the changelog");
  expect(live.chat.state.messages.filter(message => message.role === "assistant")).toHaveLength(1);
}, 30_000);

it("queues Auto references and images through existing host admission with their source provenance", async () => {
  const live = await startCore(cleanups, {
    replies: [{ pieces: ["Working", " on it"], pauseMs: 200 }, { pieces: ["Attachments received."] }],
    ports: { resolve: async () => [{ type: "reference", kind: "problems", source: "workspace", label: "#Problems", paths: ["src/main.ts"], text: "src/main.ts:3 warning" }] },
  });
  const view = openView(cleanups, live.bridge.relay, live.sync);
  await until(() => view.mirror.store.getState().synced, "the Auto attachment view");
  const first = await send(view, { sessionId: null, text: "Check the release" });
  await until(() => live.chat.state.messages.some(message => message.role === "assistant" && message.parts.some(part => part.type === "text")), "the source turn to stream");
  const queued = await send(view, { sessionId: first.sessionId, text: "Use these next", mode: "auto", references: [{ kind: "problems", label: "#Problems", source: "workspace" }], images: [IMAGE] });
  expect(queued).toMatchObject({ kind: "queued", sessionId: first.sessionId });
  await until(() => live.chat.state.messages.filter(message => message.role === "assistant" && message.state === "completed").length === 2, "the attachment turn to complete");
  const turn = await live.bridge.call("getTurn", { params: { id: queued.kind === "queued" ? queued.turnId : "" } });
  expect(turn.ok && Turn.parse(turn.value)).toMatchObject({ references: [{ kind: "problems", source: "workspace", label: "#Problems" }], images: [{ name: "shot.png", bytes: 70 }] });
  expect(live.bodies).toHaveLength(2);
  expect(lastUserText(live.bodies[1])).toContain("src/main.ts:3 warning");
  expect(lastUserText(live.bodies[1])).toContain(PNG);
}, 30_000);
