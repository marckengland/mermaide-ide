// Task 2.7: the usage UI's data path end to end, against a real Core process: the webview host
// channel → the extension's relay (with each panel's grant) → the Core's usage routes over a
// telemetry.db seeded with real rows. Also the status-bar snapshot and the cost store.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { PresetList, UsageReport, type HostToWebview, type WebviewToHost } from "@mermaide/protocol";
import { costFromRates, openTelemetryStore, type LlmCall, type TelemetryStore } from "@mermaide/telemetry";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CoreBridge } from "../../src/bridge/bridge.ts";
import type { WebviewGrant } from "../../src/bridge/relay.ts";
import { describeUsage, UsageStatus, type UsageSnapshot } from "../../src/usage/status.ts";
import { createCostStore } from "../../webview/shared/cost-store.ts";
import { connectHost, type HostChannel } from "../../webview/shared/host.ts";

const main = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..", "core", "packages", "cli", "src", "main.ts");
const SESSION = "ses_00000000000000000000000001";
const OTHER = "ses_00000000000000000000000002";
const dirs: string[] = [];
const tempDir = (name: string) => {
  const dir = mkdtempSync(join(tmpdir(), `mermaide-usage-${name}-`));
  dirs.push(dir);
  return dir;
};
const until = async (check: () => boolean, what: string, ms = 20_000): Promise<void> => {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
};

/** $1/M input, $0.10/M cache reads, $4/M output. */
const RATES = { input: 1, output: 4, cacheRead: 0.1, cacheWrite5m: undefined, cacheWrite1h: undefined, reasoning: undefined };
function call(options: { readonly sessionId: string; readonly at: Date; readonly taskId?: string; readonly priced?: boolean; readonly cacheRead?: number }): LlmCall {
  const tokens = { input: 1_000_000, cacheRead: options.cacheRead ?? 500_000, cacheWrite: null, cacheWrite5m: null, cacheWrite1h: null, output: 100_000, reasoning: null };
  const priced = options.priced ?? true;
  return {
    at: options.at,
    workspaceHash: null,
    sessionId: options.sessionId,
    turnId: null,
    step: 1,
    agentRunId: null,
    specId: options.taskId ? "usage-ui" : null,
    taskId: options.taskId ?? null,
    role: "default",
    provider: "acme",
    model: priced ? "acme/fast" : "acme/unknown",
    tokens,
    usageComplete: true,
    latencyMs: 800,
    cost: priced ? costFromRates(tokens, RATES, "catalog") : costFromRates(tokens, undefined, "unpriced"),
    providerCostUsd: null,
    priceSnapshot: null,
    source: "mermaide",
    finishReason: "stop",
    raw: null,
    filesTouched: null,
  };
}

let bridge: CoreBridge;
let telemetry: TelemetryStore;

/** A webview's host channel wired to the bridge's relay the way PanelHost wires a real panel. */
function panel(grant: WebviewGrant): { readonly host: HostChannel; readonly detach: () => void } {
  const target = new EventTarget();
  const port = {
    postMessage: (message: HostToWebview) => {
      // Webview messages are structured clones delivered asynchronously.
      const data = structuredClone(message);
      queueMicrotask(() => target.dispatchEvent(new MessageEvent("message", { data })));
      return true;
    },
  };
  const detach = bridge.relay.attach(port, grant);
  const host = connectHost({ postMessage: (message: WebviewToHost) => bridge.relay.receive(port, structuredClone(message)) }, target);
  return { host, detach };
}

beforeAll(async () => {
  const dataDir = tempDir("data");
  // The Core and this store share telemetry.db, as every Core of a user does.
  telemetry = openTelemetryStore(join(dataDir, "telemetry.db"));
  const minuteAgo = new Date(Date.now() - 60_000);
  telemetry.record(call({ sessionId: SESSION, at: minuteAgo, taskId: "2.7" }));
  telemetry.record(call({ sessionId: SESSION, at: minuteAgo, taskId: "2.7", priced: false }));
  // A session whose two calls both miss the cache (one call alone never warns: the first always misses).
  telemetry.record(call({ sessionId: OTHER, at: new Date(minuteAgo.getTime() - 1000), cacheRead: 0 }));
  telemetry.record(call({ sessionId: OTHER, at: minuteAgo, cacheRead: 0 }));
  bridge = new CoreBridge({ launch: { node: process.execPath, entry: [main], workspace: tempDir("ws"), dataDir }, onLog: () => undefined });
  bridge.start();
  await until(() => bridge.state.kind === "healthy", "healthy");
}, 60_000);

afterAll(async () => {
  await bridge.dispose();
  telemetry.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("webview host channel through the relay", () => {
  it("runs the routes a panel was granted and refuses the rest", async () => {
    const usage = panel({ routes: new Set(["getUsage"]) });
    const byModel = await usage.host.call("getUsage", { query: { group: "model" } }, UsageReport);
    expect(byModel).toMatchObject({ ok: true, value: { rows: [{ key: "acme/fast", calls: 3 }, { key: "acme/unknown", calls: 1, unpricedCalls: 1 }] } });
    // The Usage panel can't touch keys.
    expect(await usage.host.call("putSecret", { params: { name: "provider.acme" }, body: { value: "sk-test" } }, PresetList)).toMatchObject({ ok: false, error: { status: 403, code: "forbidden" } });
    // The Core validates what the webview sent.
    expect(await usage.host.call("getUsage", { query: { group: "week" } }, UsageReport)).toMatchObject({ ok: false, error: { status: 400 } });
    usage.detach();

    const settings = panel({ routes: new Set(["listPresets"]) });
    const presets = await settings.host.call("listPresets", {}, PresetList);
    expect(presets.ok && presets.value.presets.map((preset) => preset.id)).toEqual(expect.arrayContaining(["balanced", "budget", "frontier", "local-only"]));
    settings.detach();
  }, 30_000);
});

describe("cost store", () => {
  it("loads a task's receipt, keeps it current after a model call, and forgets untracked scopes", async () => {
    const { host, detach } = panel({ routes: new Set(["getUsage"]) });
    const costs = createCostStore(host, { debounceMs: 10 });
    const scope = { kind: "task", id: "2.7" } as const;
    const stop = costs.track(scope);
    await until(() => costs.store.getState().entries["task:2.7"]?.kind === "ready", "receipt");
    const first = costs.store.getState().entries["task:2.7"];
    // 1M × $1 + 0.5M × $0.10 + 0.1M × $4 for the priced call; the unpriced one adds nothing and makes it a lower bound.
    expect(first).toMatchObject({ kind: "ready", receipt: { scope, totals: { calls: 2, incompleteCalls: 1, unpricedCalls: 1 }, models: [{ model: "acme/fast" }, { model: "acme/unknown" }] } });
    if (first?.kind === "ready") expect(first.receipt?.totals.costUsd.total).toBeCloseTo(1.45, 12);

    // Another call for the task finishes; the host relays its model.usage event.
    telemetry.record(call({ sessionId: SESSION, at: new Date(), taskId: "2.7" }));
    bridge.relay.publish({ seq: 1_000_000, schemaVersion: 1, type: "model.usage", at: new Date().toISOString(), data: { record: { sessionId: SESSION } } });
    await until(() => {
      const entry = costs.store.getState().entries["task:2.7"];
      return entry?.kind === "ready" && entry.receipt?.totals.calls === 3;
    }, "refreshed receipt");

    stop();
    expect(costs.store.getState().entries["task:2.7"]).toBeUndefined();
    costs.dispose();
    detach();
  }, 30_000);

  it("reports a failed load with the reason instead of a zero", async () => {
    const { host, detach } = panel({ routes: new Set() });
    const costs = createCostStore(host);
    costs.track({ kind: "session", id: SESSION });
    await until(() => costs.store.getState().entries[`session:${SESSION}`]?.kind === "failed", "failure");
    expect(costs.store.getState().entries[`session:${SESSION}`]).toMatchObject({ kind: "failed", status: 403, previous: null });
    costs.dispose();
    detach();
  }, 30_000);
});

describe("usage status bar", () => {
  it("shows the session's cost, today's cost as a lower bound when some calls are unpriced, and the cache hit rate", async () => {
    const snapshots: (UsageSnapshot | undefined)[] = [];
    const status = new UsageStatus({ call: (route, request) => bridge.call(route, request), onChange: (snapshot) => snapshots.push(snapshot) });
    status.noteUsage(OTHER);
    await status.refresh();
    status.dispose();
    const snapshot = snapshots.at(-1);
    expect(snapshot).toMatchObject({ todayIncomplete: true, session: { calls: 2, incomplete: false }, cacheWarning: true });
    expect(snapshot?.cacheRate).toBe(0);
    expect(snapshot?.session?.usd).toBeCloseTo(2.8, 12);
    const view = describeUsage(snapshot, (message, ...args) => message.replace(/\{(\d+)\}/g, (_, index: string) => String(args[Number(index)])));
    expect(view.text).toMatch(/^\$\(warning\) \$2\.80 · today ≥\$\d+\.\d\d · 0% cached$/);
    expect(view.tooltip).toContain("The cache hit rate is under 50%. Open Usage to see why.");
    expect(view.tooltip).toContain("≥ means some calls reported incomplete usage");
  }, 30_000);

  it("shows a placeholder, not a zero, while the Core isn't reachable", () => {
    expect(describeUsage(undefined, (message) => message).text).toBe("$(graph) —");
  });
});
