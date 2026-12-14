// Task 6.4 end to end (R35.1–R35.3): what the editor sends to the chat, through the real chat
// store, ChatSync, relay, and composer, the real chat webview code, and a real Core with a fake
// model server. Cmd/Ctrl+L and Cmd/Ctrl+Shift+L put a `#File` range reference in a composer; the
// quick actions and "Ask Mermaide to fix" send prompts from the Core's prompt library templates.
// Turning a VS Code editor or diagnostic into these inputs (src/editor/ui.ts) is checked in the built app.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { PromptTemplateList, type ChatReferenceChip, type ReferencePart } from "@mermaide/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { describeDiagnostic, describeLocation, EditorActions, fileChip, FIX_DIAGNOSTIC_TEMPLATE, PromptTemplates, QUICK_ACTIONS, sliceLines, surrounding } from "../../src/editor/requests.ts";
import type { ChatHostMessage } from "../../webview/shared/host.ts";
import { openView, startCore, until, type Cleanup, type LiveCore, type View } from "./support/live-core.ts";

const cleanups: Cleanup[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const extension = join(import.meta.dirname, "..", "..");
const SOURCE = ["export function greet(name: string) {", "  const upper = name.toUpperCase();", "  return `Hello, ${nme}!`;", "}", ""].join("\n");

/** A Core whose composer reads `#File` chips from the temp workspace, ranges included, the way ReferenceResolver does. */
async function live(): Promise<LiveCore> {
  let workspace = "";
  const core = await startCore(cleanups, {
    replies: [{ pieces: ["On it."] }],
    files: { "src/greet.ts": SOURCE },
    ports: {
      resolve: async (chips): Promise<ReferencePart[]> =>
        chips.map((chip) => {
          const text = readFileSync(join(workspace, chip.source), "utf8");
          return { type: "reference", kind: chip.kind, label: chip.label, source: chip.range ? `${chip.source}:${chip.range.startLine}-${chip.range.endLine}` : chip.source, text: chip.range ? sliceLines(text, chip.range) : text };
        }),
    },
  });
  workspace = core.workspace;
  return core;
}

const actionsFor = (core: LiveCore) => new EditorActions({ store: core.chat, composer: core.composer, sync: core.sync, templates: new PromptTemplates((route, request) => core.bridge.call(route, request)) });

/** What a view's composer was handed, with the session the view showed when it arrived. */
function composed(view: View): { readonly references: readonly ChatReferenceChip[]; readonly session: string | null }[] {
  const seen: { references: readonly ChatReferenceChip[]; session: string | null }[] = [];
  view.host.onChat((message: ChatHostMessage) => {
    if (message.kind === "compose") seen.push({ references: message.references, session: view.mirror.store.getState().chat.activeSessionId });
  });
  return seen;
}

/** The last user message the model got, as JSON. */
const lastUser = (body: unknown): string => {
  const messages = typeof body === "object" && body !== null && "messages" in body && Array.isArray(body.messages) ? body.messages : [];
  return JSON.stringify(messages.filter((message: unknown) => typeof message === "object" && message !== null && "role" in message && message.role === "user").at(-1) ?? null);
};

describe("references from the editor", () => {
  it("labels a range by its lines, and sends the whole file when nothing is selected", () => {
    expect(fileChip("src/greet.ts", { startLine: 2, endLine: 3 })).toEqual({ kind: "file", label: "#File src/greet.ts:2-3", source: "src/greet.ts", range: { startLine: 2, endLine: 3 } });
    expect(fileChip("src/greet.ts", { startLine: 3, endLine: 3 }).label).toBe("#File src/greet.ts:3");
    expect(fileChip("src/greet.ts")).toEqual({ kind: "file", label: "#File src/greet.ts", source: "src/greet.ts" });
    const long = fileChip(`${"deep/".repeat(60)}file.ts`, { startLine: 1, endLine: 9 });
    expect(long.label.length).toBeLessThanOrEqual(200);
    expect(long.label).toMatch(/^#File ….*file\.ts:1-9$/);
    expect(sliceLines(SOURCE, { startLine: 2, endLine: 3 })).toBe("  const upper = name.toUpperCase();\n  return `Hello, ${nme}!`;\n");
    expect(surrounding({ startLine: 3, endLine: 3 }, 5, 10)).toEqual({ startLine: 1, endLine: 5 });
    expect(surrounding({ startLine: 40, endLine: 42 }, 100, 10)).toEqual({ startLine: 30, endLine: 52 });
    expect(describeLocation({ source: "src/greet.ts", range: { startLine: 2, endLine: 3 } })).toBe("src/greet.ts, lines 2-3");
  });

  it("Cmd/Ctrl+L adds the reference to the visible view's composer; Cmd/Ctrl+Shift+L starts a new session with it", async () => {
    const core = await live();
    const sidebar = openView(cleanups, core.bridge.relay, core.sync);
    const hidden = openView(cleanups, core.bridge.relay, core.sync, () => false);
    await until(() => sidebar.mirror.store.getState().synced && hidden.mirror.store.getState().synced, "the views to sync");
    const toSidebar = composed(sidebar);
    const toHidden = composed(hidden);
    const actions = actionsFor(core);
    const chip = fileChip("src/greet.ts", { startLine: 2, endLine: 3 });
    // A session is open, so Cmd/Ctrl+L adds to it.
    const sent = await actions.quickAction("explain", fileChip("src/greet.ts"));
    if (!sent.ok) throw new Error(sent.error.message);
    await until(() => sidebar.mirror.store.getState().chat.activeSessionId !== null, "the session to show");
    const session = core.chat.state.activeSessionId;
    actions.addToChat(chip);
    await until(() => toSidebar.length === 1, "the reference to reach the composer");
    expect(toSidebar[0]).toEqual({ references: [chip], session });
    // The new session reaches the view before its reference does.
    actions.newSessionWith(chip);
    await until(() => toSidebar.length === 2, "the new session's reference");
    expect(core.chat.state.activeSessionId).toBeNull();
    expect(toSidebar[1]).toEqual({ references: [chip], session: null });
    expect(toHidden).toEqual([]);
  }, 60_000);

  it("keeps the reference until a chat view loads when none is on screen", async () => {
    const core = await live();
    const chip = fileChip("src/greet.ts");
    actionsFor(core).addToChat(chip);
    actionsFor(core).addToChat(chip);
    const view = openView(cleanups, core.bridge.relay, core.sync);
    const seen = composed(view);
    await until(() => seen.length === 1, "the waiting reference");
    expect(seen[0]?.references).toEqual([chip]);
  }, 60_000);
});

describe("prompts from the editor", () => {
  it("sends each quick action's library template with the location and the code attached", async () => {
    const core = await live();
    const templates = await new PromptTemplates((route, request) => core.bridge.call(route, request)).list();
    const chip = fileChip("src/greet.ts", { startLine: 2, endLine: 3 });
    const result = await actionsFor(core).quickAction("explain", chip);
    expect(result.ok).toBe(true);
    await until(() => core.bodies.length === 1, "the prompt to reach the model");
    const explain = templates.find((template) => template.id === "editor/explain")?.text ?? "";
    const user = lastUser(core.bodies[0]);
    expect(user).toContain(JSON.stringify(explain.replace("{{location}}", "src/greet.ts, lines 2-3")).slice(1, -1));
    expect(user).toContain('source=\\"src/greet.ts:2-3\\" label=\\"#File src/greet.ts:2-3\\"');
    expect(user).toContain("const upper = name.toUpperCase();");
    expect(user).not.toContain("export function greet");
  }, 60_000);

  it("Ask Mermaide to fix sends the diagnostic, its range, and the code around it", async () => {
    const core = await live();
    const diagnostic = { severity: "error", message: "Cannot find name 'nme'. Did you mean 'name'?", source: "ts", code: 2552, start: { line: 3, character: 21 }, end: { line: 3, character: 24 } } as const;
    expect(describeDiagnostic(diagnostic)).toBe("error at line 3, columns 21-24: Cannot find name 'nme'. Did you mean 'name'? [ts 2552]");
    const chip = fileChip("src/greet.ts", surrounding({ startLine: 3, endLine: 3 }, 5));
    const result = await actionsFor(core).fixDiagnostic({ diagnostic, source: "src/greet.ts", chip });
    expect(result.ok).toBe(true);
    await until(() => core.bodies.length === 1, "the prompt to reach the model");
    const user = lastUser(core.bodies[0]);
    expect(user).toContain("Fix this problem in src/greet.ts:");
    expect(user).toContain("error at line 3, columns 21-24: Cannot find name 'nme'. Did you mean 'name'? [ts 2552]");
    expect(user).toContain('label=\\"#File src/greet.ts:1-5\\"');
    expect(user).toContain("export function greet");
    expect(user).not.toContain("{{");
  }, 60_000);

  it("offers the editor submenu with each quick action, whose templates the Core serves", async () => {
    const core = await live();
    const served = await core.bridge.call("listPromptTemplates", {});
    const ids = served.ok ? PromptTemplateList.parse(served.value).templates.map((template) => template.id) : [];
    for (const { template } of QUICK_ACTIONS) expect(ids).toContain(template);
    expect(ids).toContain(FIX_DIAGNOSTIC_TEMPLATE);
    const manifest = JSON.parse(readFileSync(join(extension, "package.json"), "utf8"));
    const nls = JSON.parse(readFileSync(join(extension, "package.nls.json"), "utf8"));
    const { menus, keybindings, commands, submenus } = manifest.contributes;
    expect(menus["editor/context"]).toContainEqual({ submenu: "mermaide.editor.actions", group: "1_mermaide", when: "resourceScheme == file" });
    expect(submenus).toContainEqual({ id: "mermaide.editor.actions", label: "%submenu.editor.actions%" });
    expect(menus["mermaide.editor.actions"].map((item: { command: string }) => item.command)).toEqual(["mermaide.addSelectionToChat", "mermaide.newSessionWithSelection", ...QUICK_ACTIONS.map((action) => action.command)]);
    const titles = new Map(commands.map((command: { command: string; title: string }) => [command.command, nls[command.title.slice(1, -1)]]));
    expect(QUICK_ACTIONS.map((action) => titles.get(action.command))).toEqual(["Explain", "Fix", "Add Comments", "Optimize", "Write Tests"]);
    expect(keybindings).toEqual(expect.arrayContaining([
      { command: "mermaide.addSelectionToChat", key: "ctrl+l", mac: "cmd+l", when: "editorTextFocus" },
      { command: "mermaide.newSessionWithSelection", key: "ctrl+shift+l", mac: "cmd+shift+l", when: "editorTextFocus" },
    ]));
  }, 60_000);
});
