// Task 3.1: incremental Markdown, the Mermaid guard, per-paragraph announcements, and the
// virtualization math. The browser-side behavior (drawing, focus, the live region in the DOM,
// axe-core) is checked in a real browser by test/a11y/webviews.mjs.
import { addPart, appendReasoning, appendText, DEFAULT_SELECTION, SessionId, SteerId, Turn, type ChatMessage, type ChatSnapshot, type StoredMessage } from "@mermaide/protocol";
import { replyParts } from "../../src/chat/store.ts";
import { REFERENCE_CHOICES, referenceTrigger, type PickerOptions } from "../../webview/chat/Composer.tsx";
import { highlight as searchHighlight } from "../../webview/chat/SessionSearch.tsx";
import mermaid from "mermaid";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ParagraphAnnouncer, toSpeech } from "../../webview/chat/announcer.ts";
import { splitBlocks, type Block } from "../../webview/chat/blocks.ts";
import { ChatView, type ChatViewProps } from "../../webview/chat/ChatView.tsx";
import { highlight } from "../../webview/chat/highlight.ts";
import { Markdown } from "../../webview/chat/Markdown.tsx";
import { Message, stopTitle } from "../../webview/chat/Message.tsx";
import { diagramType, MermaidGuard, type MermaidEngine, type ThemeKind } from "../../webview/chat/mermaid-guard.ts";
import { svgWidth } from "../../webview/chat/MermaidBlock.tsx";
import { computeOffsets, indexAt, visibleRange } from "../../webview/chat/virtual.ts";

const REPLY = `Intro paragraph with **bold**.

- one
- two

- three, after a blank line

\`\`\`ts
const a = 1;

const b = 2;
\`\`\`

\`\`\`mermaid
flowchart LR
  A --> B
\`\`\`

Last paragraph.`;

/** Every prefix of `text`, as a stream would deliver it one character at a time. */
const prefixes = (text: string) => Array.from({ length: text.length + 1 }, (_, index) => text.slice(0, index));

const summary = (blocks: readonly Block[]) => blocks.map((block) => (block.kind === "fence" ? `fence:${block.lang}:${block.closed}` : `md:${block.closed}`));

describe("splitBlocks (incremental Markdown)", () => {
  it("splits a finished reply into its top-level blocks, keeping a list with a blank line and code with blank lines whole", () => {
    const blocks = splitBlocks(REPLY, false);
    expect(summary(blocks)).toEqual(["md:true", "md:true", "fence:ts:true", "fence:mermaid:true", "md:true"]);
    expect(blocks[1]?.text).toBe("- one\n- two\n\n- three, after a blank line");
    expect(blocks[2]?.kind === "fence" ? blocks[2].code : "").toBe("const a = 1;\n\nconst b = 2;");
  });

  it("while streaming, only the last block is open, and a closed block never changes afterwards", () => {
    const final = splitBlocks(REPLY, false);
    for (const prefix of prefixes(REPLY)) {
      const blocks = splitBlocks(prefix, true);
      blocks.forEach((block, index) => {
        if (index < blocks.length - 1) expect(block.closed).toBe(true);
        if (block.closed) expect(block).toEqual(final[index]);
      });
    }
  });

  it("closes a fence only when its closing line is complete (``` could still become ```js)", () => {
    expect(summary(splitBlocks("```mermaid\nflowchart LR\n  A-->B\n```", true))).toEqual(["fence:mermaid:false"]);
    expect(summary(splitBlocks("```mermaid\nflowchart LR\n  A-->B\n```\n", true))).toEqual(["fence:mermaid:true"]);
    expect(summary(splitBlocks("```mermaid\nflowchart LR\n  A-->B\n```", false))).toEqual(["fence:mermaid:true"]);
    // A shorter or different marker doesn't close it; a longer one does.
    expect(summary(splitBlocks("````\ncode\n```\n", true))).toEqual(["fence::false"]);
    expect(summary(splitBlocks("~~~\ncode\n```\n~~~~\n", true))).toEqual(["fence::true"]);
    // An info string opens a new fence rather than closing one.
    expect(summary(splitBlocks("text\n```js\nx\n", true))).toEqual(["md:true", "fence:js:false"]);
  });

  it("keeps a list open after a blank line until the next line shows whether it continues", () => {
    expect(summary(splitBlocks("- a\n\n", true))).toEqual(["md:false"]);
    expect(summary(splitBlocks("- a\n\n  more of a\n", true))).toEqual(["md:false"]);
    expect(summary(splitBlocks("- a\n\nNext paragraph", true))).toEqual(["md:true", "md:false"]);
    expect(summary(splitBlocks("Para\n\n", true))).toEqual(["md:true"]);
  });
});

describe("Markdown", () => {
  const render = (text: string, streaming = false) => renderToStaticMarkup(<Markdown id="m" text={text} streaming={streaming} />);

  it("renders GitHub tables, task lists with names, links, and code blocks with their language", () => {
    const html = render("| A | B |\n|---|---|\n| 1 | 2 |\n\n- [x] done\n- [ ] todo\n\nSee [docs](https://example.com).\n\n```ts\nconst a = 1;\n```");
    expect(html).toContain('<div class="table-wrap" tabindex="0" role="region" aria-label="Table"><table>');
    expect(html).toContain("<th>A</th>");
    expect(html).toContain('<input type="checkbox" disabled="" readOnly="" aria-label="Done" checked=""/>');
    expect(html).toContain('<input type="checkbox" disabled="" readOnly="" aria-label="Not done"/>');
    expect(html).toContain('<a href="https://example.com">docs</a>');
    expect(html).toContain('<span class="code-lang">ts</span>');
    expect(html).toContain('<pre tabindex="0" aria-label="Code, ts"><code>const a = 1;</code></pre>');
  });

  it("drops raw HTML and javascript: links from model output, and shows remote images as links", () => {
    const html = render('<img src=x onerror=alert(1)> [x](javascript:alert(1)) ![logo](https://example.com/logo.png)');
    expect(html).not.toContain("onerror");
    expect(html).not.toContain("javascript:");
    expect(html).toContain('<a href="https://example.com/logo.png">logo</a>');
  });

  it("shows a Mermaid block as source until the guard has a drawing", () => {
    const html = render("```mermaid\nflowchart LR\n  A-->B\n```\n", true);
    expect(html).toContain('<span class="code-lang">mermaid</span>');
    expect(html).toContain("A--&gt;B");
    expect(html).not.toContain("<img");
  });
});

describe("highlight (Shiki)", () => {
  it("colors known languages with the theme for each theme kind, and leaves unknown ones plain", async () => {
    const dark = await highlight("const a = 1;", "ts", "dark");
    const contrast = await highlight("const a = 1;", "typescript", "high-contrast-light");
    expect(dark?.[0]?.map((token) => token.content).join("")).toBe("const a = 1;");
    expect(dark?.[0]?.find((token) => token.content === "const")?.color).toMatch(/^#[0-9A-F]{6}/i);
    expect(contrast?.[0]?.find((token) => token.content === "const")?.color).not.toBe(dark?.[0]?.find((token) => token.content === "const")?.color);
    expect(await highlight("x", "not-a-language", "dark")).toBeUndefined();
    expect(await highlight("x", "", "dark")).toBeUndefined();
    // A block rendered again (scrolled back into view) reuses its tokens.
    expect(highlight("const a = 1;", "ts", "dark")).toBe(highlight("const a = 1;", "ts", "dark"));
  });
});

describe("MermaidGuard", () => {
  /** Real mermaid.parse; drawing needs a browser, so it records what it was asked to draw. */
  const engine = () => {
    const drawn: string[] = [];
    let failTheme: ThemeKind | undefined;
    const value: MermaidEngine & { drawn: string[]; failOn(theme: ThemeKind): void } = {
      drawn,
      failOn: (theme) => {
        failTheme = theme;
      },
      parse: async (source) => (await mermaid.parse(source, { suppressErrors: true })) !== false,
      render: async (source, theme) => {
        if (theme === failTheme) throw new Error("draw failed");
        drawn.push(source);
        return `<svg style="max-width: 120.5px;">${source}</svg>`;
      },
    };
    return value;
  };

  it("never parses or draws a block whose fence is open, and draws a closed, valid one once", async () => {
    const mermaidEngine = engine();
    const guard = new MermaidGuard(mermaidEngine);
    const reply = "Look:\n\n```mermaid\nflowchart LR\n  A --> B\n```\n\nDone.";
    const views = [];
    for (const prefix of prefixes(reply)) {
      const block = splitBlocks(prefix, true).find((candidate) => candidate.kind === "fence");
      if (block?.kind === "fence") views.push(await guard.view({ key: "m:1", source: block.code, closed: block.closed, theme: "dark" }));
    }
    expect(views.filter((view) => view.kind === "diagram").length).toBeGreaterThan(0);
    // Everything before the fence closed showed as source, and only the final source was drawn.
    const firstDiagram = views.findIndex((view) => view.kind === "diagram");
    expect(views.slice(0, firstDiagram).every((view) => view.kind === "source" && view.reason === "streaming")).toBe(true);
    expect(views.slice(firstDiagram).every((view) => view.kind === "diagram")).toBe(true);
    expect(mermaidEngine.drawn).toEqual(["flowchart LR\n  A --> B"]);
  });

  it("shows a closed block that doesn't parse as source, and keeps the last good drawing when a redraw fails", async () => {
    const mermaidEngine = engine();
    const guard = new MermaidGuard(mermaidEngine);
    expect(await guard.view({ key: "bad", source: "flowchart LR\n  A -->", closed: true, theme: "dark" })).toEqual({ kind: "source", reason: "invalid" });
    const good = await guard.view({ key: "good", source: "sequenceDiagram\n  Alice->>Bob: hi", closed: true, theme: "dark" });
    expect(good.kind).toBe("diagram");
    mermaidEngine.failOn("light");
    expect(await guard.view({ key: "good", source: "sequenceDiagram\n  Alice->>Bob: hi", closed: true, theme: "light" })).toEqual(good);
    expect(guard.immediate("good")).toEqual(good);
    expect(guard.immediate("never-drawn")).toEqual({ kind: "source", reason: "streaming" });
  });

  it("retries a drawing that failed for a reason other than the source (Mermaid didn't load)", async () => {
    let attempts = 0;
    const guard = new MermaidGuard({
      parse: async () => true,
      render: async (source) => {
        attempts++;
        if (attempts === 1) throw new Error("chunk failed to load");
        return `<svg>${source}</svg>`;
      },
    });
    const request = { key: "k", source: "flowchart LR\n  A-->B", closed: true, theme: "dark" as const };
    expect(await guard.view(request)).toEqual({ kind: "source", reason: "failed" });
    expect(await guard.view(request)).toEqual({ kind: "diagram", svg: "<svg>flowchart LR\n  A-->B</svg>" });
    expect(attempts).toBe(2);
  });

  it("names diagrams by type and sizes them from Mermaid's max-width", () => {
    expect(diagramType("%% comment\n\nsequenceDiagram\n  A->>B: x")).toBe("sequenceDiagram");
    expect(diagramType("---\ntitle: Flow\n---\nflowchart TD;A-->B")).toBe("flowchart");
    expect(svgWidth('<svg style="max-width: 120.5px;">')).toBe(121);
    expect(svgWidth("<svg>")).toBeUndefined();
  });
});

describe("ParagraphAnnouncer (aria-live, once per paragraph)", () => {
  const strings = { code: (lang: string) => (lang ? `Code block, ${lang}` : "Code block"), diagram: "Diagram" };

  it("announces nothing mid-paragraph, then each finished block exactly once, in order", () => {
    const announcer = new ParagraphAnnouncer(strings);
    announcer.start("r");
    const heard: string[][] = [];
    for (const prefix of prefixes(REPLY)) {
      const next = announcer.next("r", prefix, true);
      if (next.length > 0) heard.push(next);
    }
    heard.push(announcer.next("r", REPLY, false));
    expect(heard.flat()).toEqual(["Intro paragraph with bold.", "one two three, after a blank line", "Code block, ts", "Diagram", "Last paragraph."]);
    // Far fewer updates than characters streamed: one per block.
    expect(heard.length).toBe(5);
  });

  it("doesn't read what a reply already had when the view first sees it", () => {
    const announcer = new ParagraphAnnouncer(strings);
    expect(announcer.next("old", "Old paragraph.\n\nStill streaming", true)).toEqual([]);
    expect(announcer.next("old", "Old paragraph.\n\nStill streaming.\n\n", true)).toEqual(["Still streaming."]);
  });

  it("reads Markdown as prose", () => {
    expect(toSpeech({ kind: "markdown", closed: true, text: "## A *title* with `code`\n> quoted [link](https://x.y)" }, strings)).toBe("A title with code quoted link");
    expect(toSpeech({ kind: "markdown", closed: true, text: "| A | B |\n|---|---|\n| 1 | 2 |" }, strings)).toBe("A, B 1, 2");
  });
});

describe("virtualization", () => {
  it("renders only the messages near the viewport of a 5,000-message session", () => {
    const offsets = computeOffsets(5000, (index) => (index % 3 === 0 ? 200 : 80));
    const total = offsets[5000] ?? 0;
    const bottom = visibleRange({ offsets, scrollTop: total - 900, viewport: 900, overscan: 800 });
    expect(bottom.end).toBe(5000);
    expect(bottom.end - bottom.start).toBeLessThan(40);
    const top = visibleRange({ offsets, scrollTop: 0, viewport: 900, overscan: 800 });
    expect(top.start).toBe(0);
    expect(top.end - top.start).toBeLessThan(40);
    expect(indexAt(offsets, 0)).toBe(0);
    expect(indexAt(offsets, 199.5)).toBe(0);
    expect(indexAt(offsets, 200)).toBe(1);
    expect(visibleRange({ offsets: computeOffsets(0, () => 1), scrollTop: 0, viewport: 100, overscan: 0 })).toEqual({ start: 0, end: 0 });
  });
});

describe("ChatView", () => {
  const SESSION = SessionId.parse("ses_00000000000000000000000001");
  const message = (overrides: Partial<ChatMessage> & Pick<ChatMessage, "id" | "role">): ChatMessage => ({ turnId: "trn_00000000000000000000000001", ordinal: 1, parts: [], state: null, error: null, ...overrides });
  const chat = (messages: ChatMessage[]): ChatSnapshot => ({
    rev: 3,
    sessions: [{ id: SESSION, title: "Plan", status: "working", pinned: false, createdAt: "2026-09-26T12:00:00.000Z", agent: "build", model: null, effort: null, mode: "autopilot", revert: null }],
    activeSessionId: SESSION,
    messages,
    loading: false,
    defaults: DEFAULT_SELECTION,
    attention: [],
  });
  const props = (overrides: Partial<ChatViewProps> = {}): ChatViewProps => ({
    chat: chat([]),
    synced: true,
    core: { kind: "healthy", version: "0.0.0", protocol: 1, pid: 1 },
    surface: "sidebar",
    announcements: [],
    cost: undefined,
    options: undefined,
    onSelect: () => undefined,
    onOpenInEditor: () => undefined,
    onNewSession: () => undefined,
    onSend: async () => ({ kind: "sent" }),
    onPick: async () => null,
    onChoose: () => undefined,
    onRename: async () => null,
    onPin: () => undefined,
    onExport: () => undefined,
    onSearch: async () => [],
    onAnswer: async () => null,
    onRestore: () => undefined,
    onUndoRestore: () => undefined,
    onShowChanges: () => undefined,
    ...overrides,
  });

  it("offers Restore to here on prompts only while nothing runs, and shows the restore banner (task 3.5)", () => {
    const prompt = message({ id: "u", role: "user", parts: [{ type: "text", text: "Edit it" }] });
    const running = renderToStaticMarkup(<ChatView {...props({ chat: chat([prompt, message({ id: "a", role: "assistant", state: "running_tools" })]) })} />);
    expect(running).not.toContain("Restore to here");
    const idle = chat([prompt, message({ id: "a", role: "assistant", state: "completed", parts: [{ type: "text", text: "Done." }] })]);
    const finished = { ...idle, sessions: idle.sessions.map((session) => ({ ...session, status: "completed" as const })) };
    expect(renderToStaticMarkup(<ChatView {...props({ chat: finished })} />)).toContain("Restore to here");
    const restored = { ...finished, sessions: finished.sessions.map((session) => ({ ...session, revert: { turnId: "trn_00000000000000000000000002", files: ["a.ts"] } })) };
    const html = renderToStaticMarkup(<ChatView {...props({ chat: restored })} />);
    expect(html).toContain('class="restore-banner" role="status"');
    expect(html).toContain("1 file was put back");
    expect(html).toContain("Undo restore");
  });
  it("renders messages as a feed of articles that know their position, with a live region for announcements", () => {
    const html = renderToStaticMarkup(
      <ChatView
        {...props({
          chat: chat([
            message({ id: "u", role: "user", parts: [{ type: "text", text: "Hi *there*" }] }),
            message({ id: "a", role: "assistant", state: "running_tools", parts: [{ type: "text", text: "Reading." }, { type: "tool", toolCallId: "c1", name: "read_file", status: "running" }] }),
          ]),
          announcements: [{ id: 1, text: "Reading." }],
        })}
      />,
    );
    expect(html).toContain('role="feed" aria-label="Messages in Plan" aria-busy="false"');
    expect(html).toContain('aria-posinset="1" aria-setsize="2" aria-labelledby="message-u"');
    expect(html).toContain('aria-posinset="2" aria-setsize="2" aria-labelledby="message-a"');
    // The newest message is the list's one tab stop.
    expect(html).toMatch(/data-key="u"[^>]*tabindex="-1"/);
    expect(html).toMatch(/data-key="a"[^>]*tabindex="0"/);
    // The prompt is shown as written, not as Markdown.
    expect(html).toContain('<p class="prompt">Hi *there*</p>');
    expect(html).toContain("Tool read_file: running");
    expect(html).toContain('<span class="turn-state running_tools">Running tools</span>');
    expect(html).toContain('<div class="visually-hidden" aria-live="polite" aria-relevant="additions" data-testid="chat-live"><p>Reading.</p></div>');
    expect(html).toContain('aria-label="Session"');
    expect(html).toContain(">Open in Editor<");
  });

  it("says what's going on when there's nothing to show, and tells the editor tab not to offer docking", () => {
    expect(renderToStaticMarkup(<ChatView {...props({ synced: false })} />)).toContain("Connecting…");
    expect(renderToStaticMarkup(<ChatView {...props({ chat: { ...chat([]), sessions: [], activeSessionId: null } })} />)).toContain("No sessions yet.");
    const editor = renderToStaticMarkup(<ChatView {...props({ surface: "editor", core: { kind: "failed", reason: "The Core crashed" } })} />);
    expect(editor).not.toContain("Open in Editor");
    expect(editor).toContain('role="status">The Agent Core isn&#x27;t running: The Core crashed</p>');
  });
});

describe("composer, pickers, and the parts added in task 3.2", () => {
  const SESSION = SessionId.parse("ses_00000000000000000000000001");
  const session = { id: SESSION, title: "Plan", status: "working" as const, pinned: true, createdAt: "2026-09-26T12:00:00.000Z", agent: "build", model: "acme/thinker", effort: "high" as const, mode: "autopilot" as const, revert: null };
  const base = (messages: ChatMessage[], overrides: Partial<ChatSnapshot> = {}): ChatSnapshot => ({ rev: 1, sessions: [session], activeSessionId: SESSION, messages, loading: false, defaults: DEFAULT_SELECTION, attention: [], ...overrides });
  const message = (overrides: Partial<ChatMessage> & Pick<ChatMessage, "id" | "role">): ChatMessage => ({ turnId: "trn_00000000000000000000000001", ordinal: 1, parts: [], state: null, error: null, ...overrides });
  const options: PickerOptions = {
    models: [
      { id: "acme/fast", label: "Acme: Fast", efforts: [] },
      { id: "acme/thinker", label: "Acme: Thinker", efforts: ["low", "high"] },
    ],
    agents: [
      { name: "build", description: "Builds" },
      { name: "plan", description: "Plans" },
    ],
  };
  const view = (chat: ChatSnapshot, extra: Partial<ChatViewProps> = {}) =>
    renderToStaticMarkup(
      <ChatView
        chat={chat}
        synced
        core={{ kind: "healthy", version: "0.0.0", protocol: 1, pid: 1 }}
        surface="editor"
        announcements={[]}
        cost={undefined}
        options={options}
        onSelect={() => undefined}
        onOpenInEditor={() => undefined}
        onNewSession={() => undefined}
        onSend={async () => ({ kind: "sent" })}
        onPick={async () => null}
        onChoose={() => undefined}
        onRename={async () => null}
        onPin={() => undefined}
        onExport={() => undefined}
        onSearch={async () => []}
        onAnswer={async () => null}
        onRestore={() => undefined}
        onUndoRestore={() => undefined}
        onShowChanges={() => undefined}
        {...extra}
      />,
    );

  it("offers Send, #-references, images, and the agent, model, and effort pickers for the session", () => {
    const html = view(base([message({ id: "a", role: "assistant", state: "completed", parts: [{ type: "text", text: "Done." }] })]));
    expect(html).toContain('<form class="composer" aria-label="Message composer">');
    expect(html).toContain(">Message</label>");
    expect(html).toContain('aria-haspopup="listbox" aria-expanded="false"');
    expect(html).toContain(">Attach image<");
    expect(html).toMatch(/<select aria-label="Agent"><option value="build" selected="">build<\/option><option value="plan">plan<\/option>/);
    expect(html).toMatch(/aria-label="Model">.*<option value="">Default role<\/option>.*Acme: Thinker/);
    expect(html).toMatch(/aria-label="Reasoning effort">.*<option value="low">Low<\/option><option value="high" selected="">High<\/option>/);
    expect(html).toContain('type="submit" class="send-button"');
    expect(html).toContain(">Send</button>");
    expect(html).not.toContain("While a turn runs");
    // The session tools, with Pin pressed for a pinned session.
    expect(html).toContain('aria-pressed="true">Pin<');
    expect(html).toContain(">Rename<");
    expect(html).toContain(">Export…<");
    expect(html).toContain("Plan (pinned)");
  });

  it("while a turn runs, offers Queue (the default) or Steer, and says which shortcut does the other", () => {
    const html = view(base([message({ id: "a", role: "assistant", state: "calling_model", parts: [] })]));
    expect(html).toContain('role="group" aria-label="While a turn runs"');
    expect(html).toContain('aria-pressed="true" class="active">Queue<');
    expect(html).toContain('aria-pressed="false">Steer<');
    expect(html).toContain("Enter queues it for the next turn.");
    expect(html).toContain(">Queue</button>");
  });

  it("hides the effort picker for a model without efforts, and shows the defaults when starting a new session", () => {
    const html = view(base([], { activeSessionId: null, defaults: { agent: "plan", model: "acme/fast", effort: null, mode: "autopilot" } }));
    expect(html).not.toContain("Reasoning effort");
    expect(html).toContain('<option value="plan" selected="">plan</option>');
    expect(html).toContain('<option value="acme/fast" selected="">Acme: Fast</option>');
    expect(html).toContain("Start a new session: write a message below.");
    expect(html).not.toContain(">Rename<");
  });

  it("renders thinking collapsed, steering messages with their status, and the prompt's references and images", () => {
    const html = view(
      base([
        message({ id: "u", role: "user", parts: [{ type: "text", text: "Why?" }, { type: "reference", kind: "file", label: "#File src/a.ts", source: "src/a.ts" }, { type: "image", name: "shot.png", mediaType: "image/png", bytes: 2048 }] }),
        message({
          id: "a",
          role: "assistant",
          state: "interrupted",
          parts: [
            { type: "reasoning", text: "Look at a.ts first." },
            { type: "text", text: "Reading." },
            { type: "steer", steerId: "stq_1", text: "Check b.ts too", status: "injected" },
            { type: "steer", steerId: "stq_2", text: "And c.ts", status: "dropped" },
          ],
        }),
      ]),
    );
    expect(html).toContain('<details class="reasoning"><summary>Thinking</summary><p class="reasoning-text">Look at a.ts first.</p></details>');
    expect(html).not.toContain("<details class=\"reasoning\" open");
    expect(html).toContain('<div class="steer injected"><p class="steer-label">You, while it worked</p><p class="prompt">Check b.ts too</p><p class="steer-status">Delivered</p></div>');
    expect(html).toContain("Not delivered: the turn ended first");
    expect(html).toContain(">Send as a new turn</button>");
    expect(html).toContain('<span class="chip" title="src/a.ts">#File src/a.ts</span>');
    expect(html).toContain("Image shot.png (2 KB)");
  });

  it("finds the #word being typed before the caret", () => {
    expect(referenceTrigger("Look at #fi", 11)).toEqual({ start: 8, query: "fi" });
    expect(referenceTrigger("#", 1)).toEqual({ start: 0, query: "" });
    expect(referenceTrigger("#git-d", 6)).toEqual({ start: 0, query: "gitd" });
    expect(referenceTrigger("issue#12", 8)).toBeUndefined();
    expect(referenceTrigger("#file and more", 14)).toBeUndefined();
    expect(REFERENCE_CHOICES.filter((choice) => choice.keyword.startsWith("f")).map((choice) => choice.kind)).toEqual(["file", "folder"]);
  });

  it("marks search matches", () => {
    expect(renderToStaticMarkup(<p>{searchHighlight("the parser drops tabs", [[4, 6], [17, 4]])}</p>)).toBe("<p>the <mark>parser</mark> drops <mark>tabs</mark></p>");
  });
});

describe("chat parts ordering (task 3.2)", () => {
  it("keeps pending steering messages last, so they show where the model gets them", () => {
    const pending: ChatMessage["parts"] = [{ type: "text", text: "Step one" }, { type: "steer", steerId: "s", text: "Also this", status: "pending" }];
    expect(appendText(pending, " and more.")).toEqual([{ type: "text", text: "Step one and more." }, { type: "steer", steerId: "s", text: "Also this", status: "pending" }]);
    expect(addPart(pending, { type: "tool", toolCallId: "c", name: "read", status: "running" })).toEqual([{ type: "text", text: "Step one" }, { type: "tool", toolCallId: "c", name: "read", status: "running" }, { type: "steer", steerId: "s", text: "Also this", status: "pending" }]);
    const delivered: ChatMessage["parts"] = [{ type: "text", text: "Step one" }, { type: "steer", steerId: "s", text: "Also this", status: "injected" }];
    expect(appendText(delivered, "Step two")).toEqual([...delivered, { type: "text", text: "Step two" }]);
    expect(appendReasoning([{ type: "reasoning", text: "a" }], "b")).toEqual([{ type: "reasoning", text: "ab" }]);
  });

  it("rebuilds a reply from stored messages: thinking, text, tool outcomes, and steering in order", () => {
    const turn = Turn.parse({
      id: "trn_00000000000000000000000001",
      sessionId: "ses_00000000000000000000000001",
      ordinal: 1,
      state: "completed",
      prompt: "Fix it",
      operationKey: null,
      step: 3,
      error: null,
      pendingApprovals: [],
      agent: "build",
      model: null,
      effort: null,
      references: [],
      images: [],
      steers: [
        { id: "stq_00000000000000000000000001", sessionId: "ses_00000000000000000000000001", turnId: "trn_00000000000000000000000001", text: "Use tabs", status: "injected", step: 2, createdAt: "2026-09-26T12:00:00.000Z", updatedAt: "2026-09-26T12:00:00.000Z" },
        { id: "stq_00000000000000000000000002", sessionId: "ses_00000000000000000000000001", turnId: "trn_00000000000000000000000001", text: "Too late", status: "dropped", step: null, createdAt: "2026-09-26T12:00:00.000Z", updatedAt: "2026-09-26T12:00:00.000Z" },
      ],
      createdAt: "2026-09-26T12:00:00.000Z",
      updatedAt: "2026-09-26T12:00:00.000Z",
      endedAt: "2026-09-26T12:00:00.000Z",
    });
    const at = "2026-09-26T12:00:00.000Z";
    const stored: StoredMessage[] = [
      { turnId: turn.id, ordinal: 1, role: "user", parts: [{ type: "text", text: "Fix it" }], createdAt: at },
      { turnId: turn.id, ordinal: 2, role: "assistant", parts: [{ type: "reasoning", text: "Read first." }, { type: "text", text: "Reading." }, { type: "tool-call", callId: "c1", name: "read" }, { type: "tool-call", callId: "c2", name: "grep" }], createdAt: at },
      { turnId: turn.id, ordinal: 3, role: "user", parts: [{ type: "tool-result", callId: "c1", isError: false }, { type: "tool-result", callId: "c2", isError: true }, { type: "text", text: "Use tabs", steerId: SteerId.parse("stq_00000000000000000000000001") }], createdAt: at },
      { turnId: turn.id, ordinal: 4, role: "assistant", parts: [{ type: "text", text: "Fixed, with tabs." }], createdAt: at },
    ];
    expect(replyParts(turn, stored)).toEqual([
      { type: "reasoning", text: "Read first." },
      { type: "text", text: "Reading." },
      { type: "tool", toolCallId: "c1", name: "read", status: "completed" },
      { type: "tool", toolCallId: "c2", name: "grep", status: "failed" },
      { type: "steer", steerId: "stq_00000000000000000000000001", text: "Use tabs", status: "injected" },
      { type: "text", text: "Fixed, with tabs." },
      { type: "steer", steerId: "stq_00000000000000000000000002", text: "Too late", status: "dropped" },
    ]);
  });
});

describe("the loop guard's summary card (task 3.4)", () => {
  const summary = { modelCalls: 6, toolCalls: 5, readOnlyCalls: 0, tools: [{ name: "edit", calls: 5 }], editedFiles: ["a.ts"], editedFileCount: 3 };
  const reply = (stop: NonNullable<ChatMessage["stop"]>): ChatMessage => ({ id: "t:assistant", turnId: "t", ordinal: 1, role: "assistant", parts: [], state: "failed", error: "Stopped: the agent kept repeating the same tool calls (edit).", stop });

  it("shows why the turn stopped and what the agent did, instead of the bare error", () => {
    const html = renderToStaticMarkup(<Message message={reply({ kind: "loop_guard", guard: "tool_cycle", readOnlyStreak: null, tool: "edit", detail: "Repeated tool call: edit", summary })} labelId="l" />);
    expect(html).toContain('<div class="turn-stop" role="group" aria-label="Why the turn stopped"><p class="turn-stop-title">Stopped: the agent kept repeating the same tool calls (edit).</p>');
    expect(html).toContain("Mermaide warned the agent once, then stopped the turn.");
    expect(html).toContain("<li>6 model calls</li><li>5 tool calls (0 read-only)</li><li>Most used: edit (5)</li><li>3 file changes:<ul><li><code>a.ts</code></li><li>and 2 more</li></ul></li>");
    expect(html).not.toContain("turn-error");
    expect(html).not.toContain("The check said");
  });

  it("names each guard, and shows the model check's reason", () => {
    const base = { readOnlyStreak: null, tool: null, detail: "", summary } as const;
    expect(stopTitle({ kind: "loop_guard", ...base, guard: "read_only_churn", readOnlyStreak: 30 })).toBe("Stopped: 30 read-only calls without progress.");
    expect(stopTitle({ kind: "loop_guard", ...base, guard: "repeated_text" })).toBe("Stopped: the agent kept repeating the same text.");
    expect(stopTitle({ kind: "loop_guard", ...base, guard: "tool_cycle" })).toBe("Stopped: the agent kept repeating the same tool calls.");
    const html = renderToStaticMarkup(<Message message={reply({ kind: "loop_guard", ...base, guard: "model_check", detail: "It reads the same file." })} labelId="l" />);
    expect(html).toContain("Stopped: a loop check found the agent going in circles.");
    expect(html).toContain("The check said: It reads the same file.");
  });
});
