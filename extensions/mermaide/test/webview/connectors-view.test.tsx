// Task 4.2: what the Connectors settings render, and the merge built from the picks in the
// three-way diff. Rendered to HTML in Node (plain controls, see vitest.config.ts); the browser
// checks in test/a11y/webviews.mjs run the real components with axe.
import type { ConnectorList, SyncConflictView } from "@mermaide/protocol";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ConnectorsView, mergedText, type ConnectorsViewProps } from "../../webview/connectors/ConnectorsView.tsx";

const LIST: ConnectorList = {
  priority: ["kiro", "agents-md"],
  conflicts: 1,
  connectors: [
    {
      id: "kiro",
      modes: ["off", "read", "import", "sync"],
      mode: "read",
      conflicts: 1,
      scopes: [
        { id: "kiro", scope: "workspace", root: "/w", detected: true, mode: "read", active: "read", loaded: true, items: 5, overridden: 2, problems: 0, unmapped: [{ connector: "kiro", path: "/w/.kiro/hooks/x.kiro.hook", reason: "run by hand" }] },
        { id: "kiro", scope: "user", root: "/h", detected: false, mode: "off", active: "off", loaded: false, items: 0, overridden: 0, problems: 0, unmapped: [] },
      ],
    },
    { id: "agents-md", modes: ["off", "read"], mode: "read", conflicts: 0, scopes: [{ id: "agents-md", scope: "workspace", root: "/w", detected: true, mode: "read", active: "read", loaded: true, items: 2, overridden: 0, problems: 0, unmapped: [] }] },
  ],
};
const CONFLICT: SyncConflictView = {
  id: "sync:kiro:steering/tech.md",
  connector: "kiro",
  mermaidePath: "/w/.mermaide/steering/tech.md",
  toolPath: "/w/.kiro/steering/tech.md",
  base: "a\nb\n",
  ours: "a\nB1\n",
  theirs: "a\nB2\nc\n",
  diff: { baseKnown: true, conflicts: 1, chunks: [{ kind: "same", lines: ["a"] }, { kind: "conflict", base: ["b"], ours: ["B1"], theirs: ["B2"] }, { kind: "theirs", base: [], lines: ["c"] }] },
};
const props = (overrides: Partial<ConnectorsViewProps> = {}): ConnectorsViewProps => ({
  list: LIST,
  conflicts: [CONFLICT],
  busy: new Set(),
  error: undefined,
  status: undefined,
  imported: undefined,
  openConflict: undefined,
  picks: {},
  onMode: () => undefined,
  onImport: () => undefined,
  onRefresh: () => undefined,
  onOpenConflict: () => undefined,
  onPick: () => undefined,
  onResolve: () => undefined,
  ...overrides,
});

describe("ConnectorsView", () => {
  it("shows each connector's scopes, overridden items, what isn't mapped, and only the modes it supports", () => {
    const html = renderToStaticMarkup(<ConnectorsView {...props()} />);
    expect(html).toContain("5 (2 overridden by .mermaide)");
    expect(html).toContain("run by hand");
    expect(html).toContain("1 conflict");
    // The mode picker offers off, read, and sync; Import once is a button.
    expect(html.match(/<select[^>]*aria-label="Mode for Kiro"[\s\S]*?<\/select>/)?.[0].match(/<option value="[a-z]+"/g)).toEqual(['<option value="off"', '<option value="read"', '<option value="sync"']);
    expect(html.match(/<select[^>]*aria-label="Mode for AGENTS.md"[\s\S]*?<\/select>/)?.[0].match(/<option value="[a-z]+"/g)).toEqual(['<option value="off"', '<option value="read"']);
    expect(html).toContain('aria-label="Import Kiro once into .mermaide"');
    expect(html).not.toContain('aria-label="Import AGENTS.md once into .mermaide"');
  });

  it("shows the three-way diff with base, .mermaide, and the tool's lines, and saves only once every conflict has a pick", () => {
    const closed = renderToStaticMarkup(<ConnectorsView {...props({ openConflict: CONFLICT.id })} />);
    expect(closed).toContain("Base (last sync)");
    expect(closed).toContain("Keep .mermaide");
    expect(closed).toContain("Keep Kiro");
    expect(closed).toMatch(/<button[^>]*disabled=""[^>]*>Save the merge to both sides<\/button>/);
    const picked = renderToStaticMarkup(<ConnectorsView {...props({ openConflict: CONFLICT.id, picks: { 1: "theirs" } })} />);
    expect(picked).toMatch(/<button type="button">Save the merge to both sides<\/button>/);
    expect(mergedText(CONFLICT, {})).toBeUndefined();
    expect(mergedText(CONFLICT, { 1: "ours" })).toBe("a\nB1\nc\n");
    expect(mergedText(CONFLICT, { 1: "theirs" })).toBe("a\nB2\nc\n");
  });
});
