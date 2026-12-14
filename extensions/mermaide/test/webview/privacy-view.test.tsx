// Task 4.9: what the Privacy page renders, and its filter and allowlist helpers. Rendered to HTML
// in Node (the vscode-elements controls are swapped for plain ones, see vitest.config.ts); the
// built page runs under axe and keyboard checks in `npm run test:webviews`.
import type { EgressLogRecord } from "@mermaide/protocol";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { activityQuery, DEFAULT_FILTERS, PAGE_SIZE, parseHosts, purposeLabel } from "../../webview/privacy/model.ts";
import { PrivacyView, type PrivacyViewProps } from "../../webview/privacy/PrivacyView.tsx";

const record = (overrides: Partial<EgressLogRecord> = {}): EgressLogRecord => ({
  at: "2026-10-01T10:00:00.000Z",
  host: "api.anthropic.com",
  method: "POST",
  purpose: "model:anthropic",
  sessionId: "ses_00000000000000000000000001",
  status: 200,
  bytesOut: 2048,
  bytesIn: 4096,
  durationMs: 1500,
  outcome: "ok",
  ...overrides,
});
const props = (overrides: Partial<PrivacyViewProps> = {}): PrivacyViewProps => ({
  network: { localOnly: true, allowHosts: ["gpu.lan"] },
  networkBusy: false,
  networkStatus: undefined,
  networkError: undefined,
  filters: DEFAULT_FILTERS,
  activity: {
    records: [record(), record({ host: "api.github.com", purpose: "mcp:github", outcome: "blocked", status: null, bytesIn: 0 })],
    summary: [{ host: "api.anthropic.com", purpose: "model:anthropic", requests: 3, blocked: 1, failed: 0, bytesIn: 9000, bytesOut: 3000, lastAt: "2026-10-01T10:00:00.000Z" }],
    summaryComplete: true,
    malformed: 2,
    nextCursor: 1234,
  },
  loading: false,
  error: undefined,
  onLocalOnly: () => undefined,
  onAllowHosts: () => undefined,
  onFilters: () => undefined,
  onRefresh: () => undefined,
  onLoadOlder: () => undefined,
  ...overrides,
});

describe("PrivacyView", () => {
  it("states what the audit log records and what it leaves out", () => {
    const html = renderToStaticMarkup(<PrivacyView {...props()} />);
    expect(html).toContain("What the audit log records");
    expect(html).toContain("never records request or response bodies, headers, paths, or query strings");
    expect(html).toContain("requests made by Code-OSS itself (such as Open VSX and update checks) and by third-party extensions");
    expect(html).toContain("remote MCP servers, and sandboxed commands");
  });

  it("shows local-only mode with its allowlist, each host removable by name", () => {
    const html = renderToStaticMarkup(<PrivacyView {...props()} />);
    expect(html).toMatch(/<input type="checkbox" id="local-only" aria-describedby="local-only-hint"[^>]*checked=""/);
    expect(html).toContain("<code>gpu.lan</code>");
    expect(html).toContain('aria-label="Remove gpu.lan"');
    expect(html).toContain('<label for="allow-host">Add hosts</label>');
    const off = renderToStaticMarkup(<PrivacyView {...props({ network: { localOnly: false, allowHosts: [] }, networkStatus: "Local-only mode is off." })} />);
    expect(off).not.toMatch(/id="local-only"[^>]*checked/);
    expect(off).toContain("None: in local-only mode only this machine is reachable.");
    expect(off).toContain("Local-only mode is off.");
    // Until the Core answers, the toggle can't be used.
    expect(renderToStaticMarkup(<PrivacyView {...props({ network: undefined })} />)).toMatch(/id="local-only"[^>]*disabled=""/);
  });

  it("shows the summary per host and each request, with blocked ones marked, and a way to load older ones", () => {
    const html = renderToStaticMarkup(<PrivacyView {...props()} />);
    expect(html).toContain("Requests per host and purpose in this range.");
    expect(html).toContain('<th scope="row" title="api.anthropic.com">api.anthropic.com</th><td class="text">Model provider (anthropic)</td><td>3</td><td>1</td><td>0</td><td>2.9 KB</td><td>8.8 KB</td>');
    expect(html).toContain('<tr class="blocked">');
    expect(html).toContain("MCP server (github)");
    expect(html).toContain(">Blocked<");
    expect(html).toContain("1.5 s");
    expect(html).toContain("Load older requests");
    expect(html).toContain("2 lines in the log couldn&#x27;t be read and were skipped.");
    const partial = renderToStaticMarkup(<PrivacyView {...props({ activity: { ...props().activity!, summaryComplete: false, nextCursor: null } })} />);
    expect(partial).toContain("newest part of the log");
    expect(partial).not.toContain("Load older requests");
    const empty = renderToStaticMarkup(<PrivacyView {...props({ activity: { records: [], summary: [], summaryComplete: true, malformed: 0, nextCursor: null } })} />);
    expect(empty).toContain("No requests in this range.");
    expect(renderToStaticMarkup(<PrivacyView {...props({ error: "Network activity couldn't be loaded: offline" })} />)).toContain('role="alert">Network activity couldn&#x27;t be loaded: offline');
  });
});

describe("privacy model", () => {
  it("builds the log query from the filters: the first page with its summary, older pages without", () => {
    const now = new Date("2026-10-01T12:00:00.000Z");
    expect(activityQuery(DEFAULT_FILTERS, now)).toEqual({ limit: PAGE_SIZE, from: "2026-09-30T12:00:00.000Z", summary: "true" });
    expect(activityQuery({ range: "all", host: " api.github.com ", purpose: "mcp", outcome: "blocked", session: "ses_1" }, now, { cursor: 99 })).toEqual({ limit: PAGE_SIZE, host: "api.github.com", session: "ses_1", purpose: "mcp", outcome: "blocked", cursor: 99, summary: "false" });
  });

  it("checks allowlist input as the Core does, skipping hosts already listed", () => {
    expect(parseHosts("GPU.lan, 10.0.0.5 gpu.lan [::2]", ["10.0.0.5"])).toEqual({ hosts: ["gpu.lan", "::2"], invalid: [] });
    expect(parseHosts("http://x.com, a/b, ok.lan", [])).toEqual({ hosts: ["ok.lan"], invalid: ["http://x.com", "a/b"] });
  });

  it("labels purposes, keeping unknown ones as logged", () => {
    expect(purposeLabel("model:ollama")).toBe("Model provider (ollama)");
    expect(purposeLabel("sandbox:shell")).toBe("Sandboxed command (shell)");
    expect(purposeLabel("catalog")).toBe("Model catalog");
    expect(purposeLabel("test")).toBe("test");
  });
});
