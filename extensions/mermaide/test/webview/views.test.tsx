// Task 2.7: what the usage views render. Rendered to HTML in Node (the vscode-elements controls
// are swapped for plain ones, see vitest.config.ts); the built app checks the real components.
import type { CacheHealthReport, ProviderEntry, UsageReport, UsageRow } from "@mermaide/protocol";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { buildReceipt } from "../../webview/shared/cost.ts";
import { describeCost, ReceiptCard, TaskCost } from "../../webview/shared/CostViews.tsx";
import { SettingsView, type SettingsViewProps } from "../../webview/settings/SettingsView.tsx";
import { UsageView, type UsageViewProps } from "../../webview/usage/UsageView.tsx";

const row = (key: string, overrides: Partial<Pick<UsageRow, "calls" | "incompleteCalls" | "unpricedCalls" | "cacheHitRate">> & { total?: number; reasoning?: number } = {}): UsageRow => ({
  key,
  calls: overrides.calls ?? 2,
  incompleteCalls: overrides.incompleteCalls ?? 0,
  unpricedCalls: overrides.unpricedCalls ?? 0,
  tokens: { input: 1200, cacheRead: 3400, cacheWrite5m: 500, cacheWrite1h: 0, output: 900, reasoning: overrides.reasoning ?? 0 },
  costUsd: { input: 0.0036, cacheRead: 0.001, cacheWrite5m: 0.0019, cacheWrite1h: 0, output: 0.0135, reasoning: 0, total: overrides.total ?? 0.02 },
  providerCost: { calls: 0, providerUsd: 0, oursUsd: 0 },
  cacheHitRate: overrides.cacheHitRate ?? 0.6,
  firstAt: "2026-09-26T10:00:00.000Z",
  lastAt: "2026-09-26T10:12:00.000Z",
});
const report = (group: UsageReport["group"], rows: UsageRow[]): UsageReport => ({ group, rows, truncated: false });

const usageProps = (overrides: Partial<UsageViewProps> = {}): UsageViewProps => ({
  group: "session",
  range: "7d",
  scope: "all",
  report: report("session", [row("ses_00000000000000000000000001")]),
  models: report("model", [row("anthropic/claude-sonnet-4-5")]),
  days: report("day", [row("2026-09-26", { cacheHitRate: 0.3 }), row("2026-09-27", { cacheHitRate: 0.8 })]),
  cache: undefined,
  loading: false,
  error: undefined,
  exportStatus: undefined,
  onGroup: () => undefined,
  onRange: () => undefined,
  onScope: () => undefined,
  onExport: () => undefined,
  onRefresh: () => undefined,
  receipt: undefined,
  onReceipt: () => undefined,
  ...overrides,
});

describe("UsageView", () => {
  it("shows totals with cache reads and writes as their own columns, and marks incomplete totals as lower bounds", () => {
    const html = renderToStaticMarkup(<UsageView {...usageProps({ report: report("session", [row("ses_00000000000000000000000001", { incompleteCalls: 1, unpricedCalls: 1 })]) })} />);
    expect(html).toContain(">Cache read cost<");
    expect(html).toContain(">Cache write cost<");
    expect(html).toContain("≥ $0.020");
    expect(html).toContain("1 calls reported incomplete usage");
    // Session rows open their receipt from a real button with an accessible name.
    expect(html).toContain('aria-label="Show the receipt for ses_00000000000000000000000001"');
  });

  it("warns when the cache hit rate is under 50%, names the cause, and draws the 50% line with a table for screen readers", () => {
    const cache: CacheHealthReport = { session: "ses_00000000000000000000000001", calls: 12, rate: 0.25, warning: true, cause: "model_switch", idleMisses: 0, switchMisses: 4 };
    const html = renderToStaticMarkup(<UsageView {...usageProps({ cache })} />);
    expect(html).toMatch(/<div class="notice" role="alert"><strong>The latest session’s cache hit rate is 25% over its last 12 calls\.|<div class="notice" role="alert"><strong>The latest session&#x27;s cache hit rate is 25% over its last 12 calls\./);
    expect(html).toContain("model switches (4 of the last 12 calls)");
    expect(html).toContain('role="img"');
    expect(html).toContain('class="bar low"');
    expect(html).toContain('<table class="visually-hidden"><caption>Cache hit rate per day</caption>');
  });

  it("says when a range has no calls instead of showing zeros", () => {
    const html = renderToStaticMarkup(<UsageView {...usageProps({ report: report("session", []), models: report("model", []), days: report("day", []) })} />);
    expect(html).toContain("No model calls in this range yet.");
    expect(html).toContain("No cache data in this range yet.");
    expect(html).not.toContain("$0.00");
  });

  it("shows an opened receipt above the table", () => {
    const scope = { kind: "session", id: "ses_00000000000000000000000001" } as const;
    const receipt = buildReceipt(scope, [row("acme/fast")]);
    const html = renderToStaticMarkup(<UsageView {...usageProps({ receipt: { scope, entry: { kind: "ready", receipt } } })} />);
    expect(html.indexOf("Session receipt: ses_00000000000000000000000001")).toBeGreaterThan(-1);
    expect(html.indexOf("Session receipt")).toBeLessThan(html.indexOf("Cost by session"));
    expect(html).toContain(">Close receipt<");
  });
});

describe("TaskCost and ReceiptCard", () => {
  const scope = { kind: "task", id: "2.7" } as const;

  it("describes the current task's cost for the chat header, honestly when it's incomplete or unavailable", () => {
    expect(describeCost(undefined, "Task")).toEqual({ text: "Task: …", description: "Task cost: loading" });
    expect(describeCost({ kind: "ready", receipt: null }, "Task").description).toBe("Task cost: no model calls yet");
    const incomplete = buildReceipt(scope, [row("acme/fast", { calls: 3, incompleteCalls: 1, total: 0.5 })]);
    expect(describeCost({ kind: "ready", receipt: incomplete }, "Task")).toEqual({ text: "Task: ≥ $0.500", description: "Task cost: ≥ $0.500 over 3 model calls. 1 of 3 calls reported incomplete usage, so this is a lower bound." });
    // A failed refresh keeps the last figure and says it's stale.
    expect(describeCost({ kind: "failed", status: 503, message: "The Agent Core isn't running.", previous: incomplete }, "Task")).toEqual({ text: "Task: ≥ $0.500", description: "Task cost couldn't be updated: The Agent Core isn't running." });
    const html = renderToStaticMarkup(<TaskCost entry={{ kind: "ready", receipt: incomplete }} />);
    expect(html).toContain('class="task-cost incomplete"');
    expect(html).toContain('aria-label="Task cost: ≥ $0.500 over 3 model calls.');
  });

  it("lists cache reads and writes as separate line items, reasoning as part of output, and every model used", () => {
    const receipt = buildReceipt(scope, [row("acme/fast", { reasoning: 300 }), row("acme/slow", { total: 0.9 })]);
    if (!receipt) throw new Error("expected a receipt");
    const html = renderToStaticMarkup(<ReceiptCard receipt={receipt} title="Build the usage UI" />);
    expect(html).toContain('<article class="receipt" aria-labelledby="receipt-task-2_7"><h3 id="receipt-task-2_7">Task receipt: Build the usage UI</h3>');
    expect(html).toContain("<strong>$0.920</strong>");
    expect(html).toContain("4 model calls over 12 min");
    for (const item of ["Input", "Cache read", "Cache write (5 min)", "Output", "of which reasoning"]) expect(html).toContain(`<th scope="row">${item}</th>`);
    expect(html).not.toContain("Cache write (1 hour)");
    expect(html.indexOf("acme/slow")).toBeLessThan(html.indexOf("acme/fast"));
  });
});

describe("SettingsView", () => {
  const provider = (overrides: Partial<ProviderEntry>): ProviderEntry => ({ id: "anthropic", name: "Anthropic", sdk: "anthropic", local: false, docs: null, secretName: "provider.anthropic", env: ["ANTHROPIC_API_KEY"], credential: "missing", models: 12, ...overrides });
  const props = (overrides: Partial<SettingsViewProps> = {}): SettingsViewProps => ({
    providers: [provider({}), provider({ id: "amazon-bedrock", name: "Amazon Bedrock", credential: "keychain" }), provider({ id: "ollama", name: "Ollama", local: true, credential: "not_needed" })],
    presets: [{ id: "balanced", label: "Balanced", summary: "A mix.", roles: { default: ["anthropic/claude-sonnet-4-5"] } }],
    roles: { roles: { default: ["anthropic/claude-sonnet-4-5", "ollama/qwen3"] }, resolved: { default: "ollama/qwen3" } },
    busy: new Set(),
    checks: {},
    locked: false,
    error: undefined,
    status: undefined,
    onSaveKey: () => undefined,
    onRemoveKey: () => undefined,
    onCheck: () => undefined,
    onApplyPreset: () => undefined,
    onRetry: () => undefined,
    ...overrides,
  });

  it("offers adding a key where one is needed, checking every provider, and a named button per preset", () => {
    const html = renderToStaticMarkup(<SettingsView {...props()} />);
    expect(html).toContain(">Add key<");
    expect(html).toContain(">Replace key<");
    expect(html).toContain(">Remove key<");
    expect(html).toContain(">Check connection<");
    expect(html).toContain('aria-label="Use the Balanced preset"');
    expect(html).toContain("anthropic/claude-sonnet-4-5 → ollama/qwen3");
  });

  it("asks the user to unlock a locked keychain, with a retry, and disables key actions meanwhile", () => {
    const html = renderToStaticMarkup(<SettingsView {...props({ locked: true })} />);
    expect(html).toContain('<div class="notice" role="alert">Your system keychain is locked');
    expect(html).toContain(">Retry<");
    expect(html).toMatch(/<button type="button" data-secondary="" disabled="">Add key<\/button>/);
  });

  it("explains each key check result, including providers whose keys can't be checked by listing models", () => {
    const html = renderToStaticMarkup(
      <SettingsView
        {...props({
          checks: {
            anthropic: { status: "ok", models: 12, sample: ["claude-sonnet-4-5"] },
            "amazon-bedrock": { status: "failed", reason: "unsupported", message: "Bedrock needs SigV4." },
            ollama: { status: "failed", reason: "unreachable", message: "connect ECONNREFUSED" },
          },
        })}
      />,
    );
    expect(html).toContain("Works: 12 models available (claude-sonnet-4-5).");
    expect(html).toContain("can&#x27;t check this provider&#x27;s key by listing models yet");
    expect(html).toContain("Couldn&#x27;t reach the provider. connect ECONNREFUSED");
  });
});
