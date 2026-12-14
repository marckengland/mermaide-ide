// Task 4.4 end to end below the UI: `/init` typed in a chat view starts project setup in a real
// Core (the composer calls `POST /mermaide/v1/setup`, which "Mermaide: Set Up Project" calls
// too). The fake model writes the four drafts; the Supervised setup session stops for review with
// no permission cards, the Changes model lists the drafts' hunks, an existing AGENTS.md is updated
// rather than replaced, and after the user keeps them the Core's steering picks the new files up.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Attention, PromptContext, Session } from "@mermaide/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { ChangesModel } from "../../src/changes/model.ts";
import { isInitCommand } from "../../src/chat/composer.ts";
import { approvePendingConfig, openView, startCore, until, type Cleanup } from "./support/live-core.ts";
import { ROSETTA, ROSETTA_WATCHER } from "../../../../core/packages/sandbox/test/support/rosetta.ts";

const cleanups: Cleanup[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const AGENTS_BEFORE = "# Agents\n\n- Run `npm test` before you commit.\n";
const AGENTS_AFTER = `${AGENTS_BEFORE}- Follow the steering in \`.mermaide/steering/\`.\n`;
const steering = (title: string, body: string) => `---\ninclusion: always\n---\n# ${title}\n\n${body}\n`;
const drafts = [
  { id: "call_p", name: "write", args: { path: ".mermaide/steering/product.md", content: steering("Product", "PRODUCT-DRAFT: a todo app.") } },
  { id: "call_t", name: "write", args: { path: ".mermaide/steering/tech.md", content: steering("Tech", "TECH-DRAFT: Node 24.") } },
  { id: "call_s", name: "write", args: { path: ".mermaide/steering/structure.md", content: steering("Structure", "STRUCTURE-DRAFT: src/ holds the app.") } },
  { id: "call_a", name: "write", args: { path: "AGENTS.md", content: AGENTS_AFTER } },
];

/** The tool names and system text the model got in `body` (Chat Completions format). */
const requestOf = (body: unknown): { readonly tools: string[]; readonly system: string } => {
  const record: Record<string, unknown> = typeof body === "object" && body !== null ? { ...body } : {};
  const tools = Array.isArray(record.tools) ? record.tools.map((entry: { function?: { name?: string } }) => entry.function?.name ?? "") : [];
  const messages = Array.isArray(record.messages) ? record.messages : [];
  return { tools, system: JSON.stringify(messages.filter((message: { role?: string }) => message.role === "system")) };
};

describe("/init", () => {
  it("is recognized only as the command itself", () => {
    expect(isInitCommand("/init")).toBe(true);
    expect(isInitCommand("  /init  ")).toBe(true);
    expect(isInitCommand("/init for the web app")).toBe(true);
    expect(isInitCommand("/initialize")).toBe(false);
    expect(isInitCommand("please /init")).toBe(false);
  });

  it("starts a Supervised setup session whose drafts wait in change review, and steering picks up what's kept", async ({ skip }) => {
    skip(ROSETTA, ROSETTA_WATCHER);
    const core = await startCore(cleanups, {
      files: { "AGENTS.md": AGENTS_BEFORE, "package.json": '{ "name": "todo" }\n' },
      replies: [{ pieces: ["Drafting."], toolCalls: drafts }, { pieces: ["Drafts ready for review."] }],
    });
    const view = openView(cleanups, core.bridge.relay, core.sync);
    await until(() => view.mirror.store.getState().synced, "the view to sync");
    const changes = new ChangesModel({ call: (route, request) => core.bridge.call(route, request) });
    cleanups.push(() => changes.dispose());
    core.bridge.onEvent((event) => changes.handle(event));

    const sent = await view.host.chatCall({ type: "chat.send", sessionId: null, text: "/init", references: [], images: [], mode: "queue" });
    expect(sent).toMatchObject({ ok: true, value: { kind: "queued", fellBack: false } });
    const sessionId = core.chat.state.activeSessionId;
    if (!sessionId) throw new Error("no session");
    const session = await core.bridge.call("getSession", { params: { id: sessionId } });
    expect(session.ok && Session.parse(session.value)).toMatchObject({ agent: "project-setup", mode: "supervised", title: "Project setup" });
    changes.setSession(sessionId);
    await until(() => changes.turns[0]?.state === "awaiting_review" && changes.turns[0].files.length === 4, "the four drafts in the Changes model", 30_000);

    // Only the review card: the drafts' writes didn't ask.
    const attention = await core.bridge.call("listAttention", { query: {} });
    const cards = attention.ok ? Attention.array().parse((attention.value as { attention: unknown }).attention) : [];
    expect(cards.map((card) => card.kind)).toEqual(["review"]);
    // The model ran as project-setup, with only its tools.
    const first = requestOf(core.bodies[0]);
    expect(first.system).toContain("project-setup agent");
    expect(first.tools).toContain("write");
    for (const name of ["shell", "task", "todo"]) expect(first.tools).not.toContain(name);

    const [turn] = changes.turns;
    if (!turn) throw new Error("no turn");
    expect(turn.files.map((file) => [file.path, file.status]).sort()).toEqual([
      [".mermaide/steering/product.md", "added"],
      [".mermaide/steering/structure.md", "added"],
      [".mermaide/steering/tech.md", "added"],
      ["AGENTS.md", "modified"],
    ]);
    expect(turn.files.find((file) => file.path === "AGENTS.md")).toMatchObject({ additions: 1, deletions: 0 });

    // Reject structure.md, accept the rest.
    for (const ref of changes.hunksFor(".mermaide/steering/structure.md")) expect((await changes.decide(ref, "reject")).ok).toBe(true);
    for (const file of [".mermaide/steering/product.md", ".mermaide/steering/tech.md", "AGENTS.md"]) {
      for (const ref of changes.hunksFor(file)) expect((await changes.decide(ref, "accept")).ok).toBe(true);
    }
    expect(readFileSync(join(core.workspace, "AGENTS.md"), "utf8")).toBe(AGENTS_AFTER);
    await until(() => changes.turns[0]?.state === "completed", "the review to end");
    await approvePendingConfig(core);

    // A new session's prompt carries the kept steering (the Core compiled the config again).
    const created = await core.bridge.call("createSession", { body: {} });
    if (!created.ok) throw new Error(created.error.message);
    const id = Session.parse(created.value).id;
    let sections: string[] = [];
    await until(() => {
      void core.bridge.call("getPromptContext", { params: { id } }).then((context) => {
        if (context.ok) sections = PromptContext.parse(context.value).sections.map((section) => section.id);
      });
      return sections.includes("steering:product") && sections.includes("steering:tech");
    }, "the kept steering in the prompt");
    expect(sections).not.toContain("steering:structure");
  }, 90_000);
});
