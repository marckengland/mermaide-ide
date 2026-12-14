// Task 3.1: one chat store in the extension host, mirrored into the sidebar view and the editor
// tab (R1.5). Runs against a real Core process and a fake model server that streams a reply;
// each view is the real webview code (connectHost + the mirror) behind the real relay, with
// messages structured-cloned the way postMessage does.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { EMPTY_CHAT, Session, SessionId, type ChatSnapshot, type EventEnvelope, type HostToWebview, type RouteId } from "@mermaide/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { CoreBridge } from "../../src/bridge/bridge.ts";
import { WebviewRelay, type WebviewPort } from "../../src/bridge/relay.ts";
import { ChatStore } from "../../src/chat/store.ts";
import { ChatSync, coalesce } from "../../src/chat/sync.ts";
import { createChatMirror, type ChatMirror } from "../../webview/chat/mirror.ts";
import { connectHost } from "../../webview/shared/host.ts";

const main = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..", "core", "packages", "cli", "src", "main.ts");
const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const until = async (check: () => boolean, what: string, ms = 20_000): Promise<void> => {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
};

interface View {
  readonly port: WebviewPort;
  readonly mirror: ChatMirror;
  readonly sent: unknown[];
  /** While false the view drops what the host sends (a hidden view), so it misses patches. */
  receiving: boolean;
  select(sessionId: SessionId): void;
}

/** A chat webview: the real webview host channel and mirror, attached to the real relay and ChatSync. */
function openView(relay: WebviewRelay, sync: ChatSync, visible = () => true): View {
  const target = new EventTarget();
  const sent: unknown[] = [];
  const link = { receiving: true };
  const port: WebviewPort = {
    postMessage: (message: HostToWebview) => {
      if (link.receiving) queueMicrotask(() => target.dispatchEvent(new MessageEvent("message", { data: structuredClone(message) })));
      return true;
    },
  };
  cleanups.push(relay.attach(port, { routes: new Set<RouteId>(["getUsage"]), chat: sync }));
  cleanups.push(sync.attach(port, { visible }));
  const host = connectHost(
    {
      postMessage: (message) => {
        sent.push(message);
        relay.receive(port, structuredClone(message));
      },
    },
    target,
  );
  const mirror = createChatMirror(host);
  cleanups.push(() => mirror.dispose());
  return {
    port,
    mirror,
    sent,
    get receiving() {
      return link.receiving;
    },
    set receiving(value: boolean) {
      link.receiving = value;
    },
    select: (sessionId) => host.chat({ type: "chat.select", sessionId }),
  };
}

const chunk = (content: string | null, finish: string | null = null) => ({ id: "c", object: "chat.completion.chunk", created: 1, model: "m", choices: [{ index: 0, delta: content === null ? {} : { role: "assistant", content }, finish_reason: finish }] });

const REPLY = ["Here is the plan", ".\n\nFirst paragraph done.\n\n```mer", "maid\nflowchart LR\n  A-->B\n``", "`\n\nAll set."];

/** A fake Chat Completions server that streams REPLY in pieces, pausing between them. */
async function fakeModel(): Promise<number> {
  const server: Server = createServer((req, res) => {
    req.resume();
    req.on("end", async () => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      for (const piece of REPLY) {
        res.write(`data: ${JSON.stringify(chunk(piece))}\n\n`);
        await new Promise((resolve) => setTimeout(resolve, 40));
      }
      res.write(`data: ${JSON.stringify(chunk(null, "stop"))}\n\n`);
      res.write(`data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", created: 1, model: "m", choices: [], usage: { prompt_tokens: 10, completion_tokens: 8, total_tokens: 18 } })}\n\n`);
      res.end("data: [DONE]\n\n");
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const address = server.address();
  return typeof address === "object" && address ? address.port : 0;
}

async function startCore(): Promise<{ bridge: CoreBridge; chat: ChatStore; sync: ChatSync }> {
  const port = await fakeModel();
  const dir = mkdtempSync(join(tmpdir(), "mermaide-chat-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const models = join(dir, "models.yaml");
  writeFileSync(
    models,
    `version: 1
providers:
  fake: { name: Fake, sdk: openai-compatible, api: "http://127.0.0.1:${port}/v1", env: [FAKE_API_KEY] }
models:
  fake/model-1: { price: { input: 2, output: 8 } }
roles:
  default: [fake/model-1]
`,
  );
  const dataDir = join(dir, "data");
  const workspace = join(dir, "ws");
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  mkdirSync(workspace, { recursive: true });
  const logs: string[] = [];
  const bridge = new CoreBridge({
    launch: { node: process.execPath, entry: [main], workspace, dataDir, env: { MERMAIDE_MODELS_FILE: models, FAKE_API_KEY: "sk-fake", MERMAIDE_DEFAULT_MODEL: "" } },
    onLog: (line) => logs.push(line),
  });
  const chat = new ChatStore({ call: (route, request) => bridge.call(route, request), onLog: (line) => logs.push(line) });
  const sync = new ChatSync(chat);
  bridge.onEvent((event) => chat.handle(event));
  bridge.onReset(() => void chat.refresh());
  bridge.onState((state) => {
    if (state.kind === "healthy") void chat.refresh();
  });
  cleanups.push(async () => {
    sync.dispose();
    await bridge.dispose();
  });
  bridge.start();
  await until(() => bridge.state.kind === "healthy", "the Core to be healthy");
  return { bridge, chat, sync };
}

async function createSession(bridge: CoreBridge, title: string): Promise<SessionId> {
  const created = await bridge.call("createSession", { body: { title } });
  if (!created.ok) throw new Error(created.error.message);
  return Session.parse(created.value).id;
}

/** A view's copy, minus the revision counter (each view is at the host's revision anyway). */
const shown = (view: View): Omit<ChatSnapshot, "rev"> => {
  const { rev: _rev, ...rest } = view.mirror.store.getState().chat;
  return rest;
};
const hostState = (chat: ChatStore): Omit<ChatSnapshot, "rev"> => {
  const { rev: _rev, ...rest } = chat.state;
  return rest;
};

describe("chat store sync (sidebar view and editor tab)", () => {
  it("streams a turn from the Core into both views, which end with the host's exact state", async () => {
    const { bridge, chat, sync } = await startCore();
    const sidebar = openView(bridge.relay, sync);
    const editor = openView(bridge.relay, sync);
    const sessionId = await createSession(bridge, "Plan the release");
    const turn = await bridge.call("createTurn", { params: { id: sessionId }, body: { prompt: "Make a plan" } });
    expect(turn.ok).toBe(true);
    await until(() => chat.state.messages.some((message) => message.role === "assistant" && message.state === "completed"), "the turn to complete in the host store");
    await until(() => [sidebar, editor].every((view) => JSON.stringify(shown(view)) === JSON.stringify(hostState(chat))), "both views to match the host");
    const state = chat.state;
    expect(state.activeSessionId).toBe(sessionId);
    expect(state.sessions.map((session) => session.title)).toContain("Plan the release");
    expect(state.messages.map((message) => message.role)).toEqual(["user", "assistant"]);
    expect(state.messages[0]?.parts).toEqual([{ type: "text", text: "Make a plan" }]);
    // The reply arrived as deltas and the views got it as batched appends, in order.
    expect(state.messages[1]?.parts).toEqual([{ type: "text", text: REPLY.join("") }]);
    expect(shown(sidebar)).toEqual(shown(editor));
    // Each view synced once, then followed patches.
    for (const view of [sidebar, editor]) expect(view.sent.filter((message) => typeof message === "object" && message !== null && "type" in message && message.type === "chat.sync")).toHaveLength(1);
  }, 60_000);

  it("brings a view that missed patches or opened late up to date, and a pick in one view shows in both", async () => {
    const { bridge, chat, sync } = await startCore();
    const first = await createSession(bridge, "First");
    const second = await createSession(bridge, "Second");
    await until(() => chat.state.sessions.length === 2, "both sessions in the store");
    const sidebar = openView(bridge.relay, sync);
    const editor = openView(bridge.relay, sync);
    // The editor tab is hidden while a turn streams: it misses those patches.
    editor.receiving = false;
    await until(() => sidebar.mirror.store.getState().synced, "the sidebar to sync");
    sidebar.select(first);
    await until(() => chat.state.activeSessionId === first && !chat.state.loading, "the host to show the first session");
    const turn = await bridge.call("createTurn", { params: { id: first }, body: { prompt: "Stream while hidden" } });
    expect(turn.ok).toBe(true);
    await until(() => chat.state.messages.some((message) => message.state === "completed"), "the turn to complete");
    await until(() => JSON.stringify(shown(sidebar)) === JSON.stringify(hostState(chat)), "the sidebar to match");
    // Shown again: the next patch doesn't follow the last one it saw, so it asks for a snapshot.
    editor.receiving = true;
    editor.select(second);
    await until(() => chat.state.activeSessionId === second && !chat.state.loading, "the host to switch sessions");
    await until(() => [sidebar, editor].every((view) => JSON.stringify(shown(view)) === JSON.stringify(hostState(chat))), "both views to match again");
    expect(shown(sidebar).activeSessionId).toBe(second);
    expect(shown(editor).messages).toEqual([]);
    // A view opened now starts from a snapshot.
    const late = openView(bridge.relay, sync);
    await until(() => late.mirror.store.getState().synced, "the late view to sync");
    expect(shown(late)).toEqual(hostState(chat));
  }, 60_000);
});

describe("ChatSync", () => {
  const envelope = (seq: number, type: string, data: unknown): EventEnvelope => ({ seq, schemaVersion: 1, type, at: new Date(0).toISOString(), data });
  const SESSION = "ses_00000000000000000000000001";
  const TURN = "trn_00000000000000000000000001";

  const OTHER = "ses_00000000000000000000000002";
  const OTHER_TURN = "trn_00000000000000000000000002";
  const at = new Date(0).toISOString();
  const session = (id: string, title: string) => ({ id, title, titleSource: "user", type: "vibe", mode: "autopilot", status: "working", pinned: false, model: null, effort: null, agent: "build", createdAt: at, updatedAt: at });
  const turnOf = (id: string, sessionId: string, state = "calling_model") => ({
    id,
    sessionId,
    ordinal: 1,
    state,
    prompt: `Prompt of ${id}`,
    operationKey: null,
    step: 1,
    error: null,
    pendingApprovals: [],
    agent: "build",
    model: null,
    effort: null,
    references: [],
    images: [],
    steers: [],
    createdAt: at,
    updatedAt: at,
    endedAt: null,
  });

  /** A Core with two sessions of one turn each, for the store's snapshot calls. */
  const core = (): ChatStore =>
    new ChatStore({
      call: async (route, request) => {
        const id = request.params?.id;
        switch (route) {
          case "listSessions":
            return { ok: true, value: { sessions: [session(SESSION, "One"), session(OTHER, "Two")] } };
          case "listTurns":
            return { ok: true, value: { turns: id === OTHER ? [turnOf(OTHER_TURN, OTHER, "completed")] : [turnOf(TURN, SESSION, "completed")] } };
          case "getTurn":
            return { ok: true, value: id === OTHER_TURN ? turnOf(OTHER_TURN, OTHER) : turnOf(TURN, SESSION) };
          default:
            return { ok: false, error: { status: 404, code: "not_found", message: route } };
        }
      },
    });

  it("keeps reply text streamed while its session wasn't shown, and after switching away and back", async () => {
    const chat = core();
    await chat.refresh();
    expect(chat.state.activeSessionId).toBe(SESSION);
    chat.handle(envelope(1, "turn.state", { sessionId: SESSION, turnId: TURN, from: "queued", to: "calling_model", step: 1, reason: null }));
    chat.handle(envelope(2, "turn.delta", { sessionId: SESSION, turnId: TURN, step: 1, text: "Shown reply." }));
    // Streams in the session that isn't shown (the user picked one, so the chat doesn't follow).
    await chat.select(SessionId.parse(SESSION));
    chat.handle(envelope(3, "turn.delta", { sessionId: OTHER, turnId: OTHER_TURN, step: 1, text: "Background " }));
    chat.handle(envelope(4, "turn.tool_call", { sessionId: OTHER, turnId: OTHER_TURN, toolCallId: "c1", name: "read_file", status: "completed" }));
    chat.handle(envelope(5, "turn.delta", { sessionId: OTHER, turnId: OTHER_TURN, step: 1, text: "reply." }));
    expect(chat.state.messages.map((message) => message.id)).toEqual([`${TURN}:user`, `${TURN}:assistant`]);
    await chat.select(SessionId.parse(OTHER));
    expect(chat.state.messages.find((message) => message.role === "assistant")?.parts).toEqual([
      { type: "text", text: "Background " },
      { type: "tool", toolCallId: "c1", name: "read_file", status: "completed" },
      { type: "text", text: "reply." },
    ]);
    await chat.select(SessionId.parse(SESSION));
    expect(chat.state.messages.find((message) => message.role === "assistant")?.parts).toEqual([{ type: "text", text: "Shown reply." }]);
  });

  it("rebuilds a finished reply from the Core when this window didn't see all of it (task 3.2)", async () => {
    const stored = [
      { turnId: TURN, ordinal: 1, role: "user", parts: [{ type: "text", text: `Prompt of ${TURN}` }], createdAt: at },
      { turnId: TURN, ordinal: 2, role: "assistant", parts: [{ type: "text", text: "The whole reply." }], createdAt: at },
    ];
    let state = "calling_model";
    const chat = new ChatStore({
      call: async (route) => {
        switch (route) {
          case "listSessions":
            return { ok: true, value: { sessions: [session(SESSION, "One")] } };
          case "listTurns":
            return { ok: true, value: { turns: [turnOf(TURN, SESSION, state)] } };
          case "listMessages":
            return { ok: true, value: { messages: stored } };
          case "getTurn":
            return { ok: true, value: turnOf(TURN, SESSION, state) };
          default:
            return { ok: false, error: { status: 404, code: "not_found", message: route } };
        }
      },
    });
    await chat.refresh();
    // The window joins mid-reply: only the end of the text streams in.
    chat.handle(envelope(1, "turn.delta", { sessionId: SESSION, turnId: TURN, step: 1, text: " reply." }));
    state = "completed";
    chat.handle(envelope(2, "turn.state", { sessionId: SESSION, turnId: TURN, from: "calling_model", to: "completed", step: 1, reason: "final answer" }));
    await chat.refresh();
    expect(chat.state.messages.find((message) => message.role === "assistant")?.parts).toEqual([{ type: "text", text: "The whole reply." }]);
  });

  it("shows a loop guard's stop on the reply, live and after a reload (task 3.4)", async () => {
    const stop = {
      kind: "loop_guard",
      guard: "read_only_churn",
      readOnlyStreak: 30,
      tool: null,
      detail: "30 read-only tool calls in a row",
      summary: { modelCalls: 30, toolCalls: 29, readOnlyCalls: 29, tools: [{ name: "read", calls: 29 }], editedFiles: [], editedFileCount: 0 },
    };
    let turn: Record<string, unknown> = turnOf(TURN, SESSION);
    const chat = new ChatStore({
      call: async (route) => {
        switch (route) {
          case "listSessions":
            return { ok: true, value: { sessions: [session(SESSION, "One")] } };
          case "listTurns":
            return { ok: true, value: { turns: [turn] } };
          case "listMessages":
            return { ok: true, value: { messages: [] } };
          case "getTurn":
            return { ok: true, value: turn };
          default:
            return { ok: false, error: { status: 404, code: "not_found", message: route } };
        }
      },
    });
    await chat.refresh();
    const message = "Stopped: 30 read-only calls without progress.";
    chat.handle(envelope(1, "turn.state", { sessionId: SESSION, turnId: TURN, from: "calling_model", to: "failed", step: 30, reason: message, stop }));
    expect(chat.state.messages.find((entry) => entry.role === "assistant")).toMatchObject({ state: "failed", error: message, stop });
    // Another window, or a reload: the stop comes from the turn itself.
    turn = { ...turnOf(TURN, SESSION, "failed"), error: message, stop };
    const fresh = new ChatStore({ call: async (route) => (route === "listSessions" ? { ok: true, value: { sessions: [session(SESSION, "One")] } } : route === "listTurns" ? { ok: true, value: { turns: [turn] } } : { ok: true, value: { messages: [] } }) });
    await fresh.refresh();
    expect(fresh.state.messages.find((entry) => entry.role === "assistant")).toMatchObject({ state: "failed", error: message, stop });
  });

  it("batches a burst of deltas into one patch per 16 ms, with consecutive appends merged", async () => {
    const chat = core();
    const sync = new ChatSync(chat);
    const posted: HostToWebview[] = [];
    const port: WebviewPort = { postMessage: (message) => posted.push(message) > 0 };
    sync.attach(port, { visible: () => true });
    await chat.refresh();
    chat.handle(envelope(1, "turn.state", { sessionId: SESSION, turnId: TURN, from: null, to: "calling_model", step: 1, reason: null }));
    for (const text of ["a", "b", "c"]) chat.handle(envelope(2, "turn.delta", { sessionId: SESSION, turnId: TURN, step: 1, text }));
    await new Promise((resolve) => setTimeout(resolve, 60));
    const patches = posted.filter((message) => message.type === "chat.patch");
    expect(patches).toHaveLength(1);
    const appends = patches[0]?.type === "chat.patch" ? patches[0].ops.filter((op) => op.op === "append") : [];
    expect(appends).toEqual([{ op: "append", id: `${TURN}:assistant`, text: "abc" }]);
    sync.dispose();
  });

  it("announces from one view: the focused one while it's visible, else the first visible one", () => {
    const chat = new ChatStore({ call: async () => ({ ok: false, error: { status: 503, code: "unavailable", message: "" } }) });
    const sync = new ChatSync(chat);
    const announced = new Map<string, boolean>();
    const port = (name: string): WebviewPort => ({ postMessage: (message) => (message.type === "chat.announcer" ? announced.set(name, message.announce) : announced).size >= 0 });
    let editorVisible = true;
    const sidebar = port("sidebar");
    const editor = port("editor");
    sync.attach(sidebar, { visible: () => true });
    sync.attach(editor, { visible: () => editorVisible });
    expect(Object.fromEntries(announced)).toEqual({ sidebar: true });
    sync.receive(editor, { type: "chat.focus" });
    expect(Object.fromEntries(announced)).toEqual({ sidebar: false, editor: true });
    editorVisible = false;
    sync.visibilityChanged();
    expect(Object.fromEntries(announced)).toEqual({ sidebar: true, editor: false });
    sync.dispose();
  });

  it("merges only consecutive appends to the same message", () => {
    const pending: Parameters<typeof coalesce>[0] = [];
    coalesce(pending, { op: "append", id: "a", text: "1" });
    coalesce(pending, { op: "append", id: "a", text: "2" });
    coalesce(pending, { op: "append", id: "b", text: "3" });
    coalesce(pending, { op: "append", id: "a", text: "4" });
    expect(pending).toEqual([
      { op: "append", id: "a", text: "12" },
      { op: "append", id: "b", text: "3" },
      { op: "append", id: "a", text: "4" },
    ]);
  });

  it("refuses chat messages from a view that wasn't granted chat", () => {
    const rejected: string[] = [];
    const relay = new WebviewRelay({ onRejected: (detail) => rejected.push(detail) });
    const port: WebviewPort = { postMessage: () => true };
    relay.attach(port, { routes: new Set<RouteId>(["getUsage"]) });
    relay.receive(port, { type: "chat.sync" });
    expect(rejected).toEqual(["a webview sent chat.sync, which only chat views may"]);
    expect(EMPTY_CHAT.messages).toEqual([]);
  });
});
