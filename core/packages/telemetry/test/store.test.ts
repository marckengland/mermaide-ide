// telemetry.db (task 2.6, R15.2 and R15.5): one row per call, price snapshots, and rollup views.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Catalog } from "@mermaide/catalog";
import { UsageGroup } from "@mermaide/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { costFromSnapshot, openTelemetryStore, priceCall, storedTokens, unavailableTelemetryStore, type RollupFilter, type TelemetryStore, type UsageInput } from "../src/index.ts";

// Cleanups run in reverse, so a test's stores are closed before its folder is removed (Windows
// keeps an open database's files locked); the retries are a backstop for a handle released late.
const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});
const tempDir = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "mermaide-telemetry-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  return dir;
};
const rows = (store: TelemetryStore, filter: RollupFilter) => store.rollup(filter).rows;
const open = (path = ":memory:"): TelemetryStore => {
  const store = openTelemetryStore(path);
  cleanups.push(() => store.close());
  return store;
};

const catalog = new Catalog({
  bundled: {
    version: 1,
    providers: { acme: { sdk: "anthropic" }, ollama: { sdk: "ollama", local: true } },
    models: {
      "acme/fast": { price: { input: 1, output: 4, cacheRead: 0.1, cacheWrite5m: 1.25 } },
      "acme/big": { price: { input: 2, output: 8 }, cliffs: [{ aboveInputTokens: 200_000, scope: "request", input: 4, output: 16 }] },
    },
  },
});

const usage = (overrides: Partial<UsageInput> = {}): UsageInput => ({
  at: "2026-09-26T10:00:00.000Z",
  sessionId: "ses_00000000000000000000000001",
  turnId: "trn_00000000000000000000000001",
  step: 1,
  model: "acme/fast",
  provider: "acme",
  input: 1000,
  cacheRead: 4000,
  cacheWrite: 2000,
  cacheWrite5m: null,
  cacheWrite1h: null,
  output: 500,
  reasoning: 100,
  finishReason: "stop",
  incomplete: false,
  latencyMs: 1234.4,
  providerCostUsd: null,
  raw: { input_tokens: 1000 },
  ...overrides,
});

describe("recording calls", () => {
  it("stores every column of R15.2, its cost line items, and its price snapshot once", () => {
    const store = open();
    const first = store.record(priceCall({ catalog, usage: usage(), workspaceHash: "a".repeat(32), role: "default" }));
    store.record(priceCall({ catalog, usage: usage({ step: 2 }), workspaceHash: "a".repeat(32) }));
    expect(first).toMatch(/^llm_[0-9a-z]{26}$/);
    const row = store.call(first);
    expect(row).toMatchObject({
      session_id: "ses_00000000000000000000000001",
      turn_id: "trn_00000000000000000000000001",
      model: "acme/fast",
      input_tokens: 1000,
      cache_read_tokens: 4000,
      cache_write_5m: 2000,
      // No TTL breakdown was reported, so nothing is claimed about 1-hour writes.
      cache_write_1h: null,
      output_tokens: 500,
      reasoning_tokens: 100,
      latency_ms: 1234,
      cost_basis: "catalog",
      cost_complete: 1,
      usage_complete: 1,
      source: "mermaide",
      raw_usage: '{"input_tokens":1000}',
    });
    // 1000 × $1 + 4000 × $0.10 + 2000 × $1.25 + 500 × $4, per million.
    expect(row?.cost_input_usd).toBeCloseTo(0.001, 12);
    expect(row?.cost_cache_read_usd).toBeCloseTo(0.0004, 12);
    expect(row?.cost_cache_write_5m_usd).toBeCloseTo(0.0025, 12);
    expect(row?.cost_output_usd).toBeCloseTo(0.002, 12);
    expect(row?.cost_reasoning_usd).toBeNull();
    expect(row?.cost_usd).toBeCloseTo(0.0059, 12);

    const snapshotId = row?.price_snapshot_id ?? "";
    const snapshot = store.snapshot(snapshotId);
    expect(snapshot).toMatchObject({ model: "acme/fast", capturedMs: Date.parse("2026-09-26T10:00:00.000Z") });
    // The stored row and its snapshot alone reproduce the stored cost.
    if (!row) throw new Error("no row");
    const recomputed = costFromSnapshot({ pricing: snapshot?.pricing ?? "", local: false, tokens: storedTokens(row), at: new Date(row.ts_ms) });
    expect(recomputed.usd).toBe(row.cost_usd);
  });

  it("recomputes from the row alone when cache writes were reported only by TTL and cross a cliff", () => {
    const store = open();
    const call = priceCall({ catalog, usage: usage({ model: "acme/big", input: 1000, cacheRead: 0, cacheWrite: null, cacheWrite5m: 150_000, cacheWrite1h: 100_000 }), workspaceHash: null });
    const row = store.call(store.record(call));
    if (!row?.price_snapshot_id) throw new Error("no row");
    const recomputed = costFromSnapshot({ pricing: store.snapshot(row.price_snapshot_id)?.pricing ?? "", local: false, tokens: storedTokens(row), at: new Date(row.ts_ms) });
    // 251,000 input tokens: above the 200K cliff ($4 instead of $2).
    expect(recomputed.items.find((item) => item.kind === "input")?.ratePerMillion).toBe(4);
    expect(recomputed.usd).toBe(row.cost_usd);
  });

  it("records unpriced, local, and incomplete calls without inventing numbers", () => {
    const store = open();
    const unpriced = store.call(store.record(priceCall({ catalog, usage: usage({ model: "acme/unknown" }), workspaceHash: null })));
    expect(unpriced).toMatchObject({ cost_basis: "unpriced", cost_complete: 0, cost_usd: null, cost_input_usd: null, price_snapshot_id: null });
    const local = store.call(store.record(priceCall({ catalog, usage: usage({ model: "ollama/qwen3", provider: "ollama", cacheRead: null, cacheWrite: null }), workspaceHash: null })));
    expect(local).toMatchObject({ cost_basis: "local", cost_complete: 1, cost_usd: 0, cache_read_tokens: null, cache_write_5m: null });
    const missing = store.call(store.record(priceCall({ catalog, usage: usage({ output: null, incomplete: true }), workspaceHash: null })));
    expect(missing).toMatchObject({ usage_complete: 0, cost_complete: 0, output_tokens: null, cost_output_usd: null });
  });

  it("keeps OpenRouter's reported cost next to ours", () => {
    const store = open();
    expect(store.call(store.record(priceCall({ catalog, usage: usage({ providerCostUsd: 0.0061 }), workspaceHash: null })))?.provider_cost_usd).toBe(0.0061);
    store.record(priceCall({ catalog, usage: usage({ step: 2 }), workspaceHash: null }));
    // The cross-check compares like with like: only the calls the provider priced.
    const [row] = rows(store, { group: "model" });
    expect(row?.calls).toBe(2);
    expect(row?.providerCost).toEqual({ calls: 1, providerUsd: 0.0061, oursUsd: expect.closeTo(0.0059, 12) });
  });

  it("stands in for a telemetry.db that can't be opened, failing every call with the reason", () => {
    const path = join(tempDir(), "telemetry.db");
    writeFileSync(path, "this is not a database, it's 100 bytes of text ".repeat(3));
    let reason = "";
    try {
      open(path);
    } catch (error) {
      reason = error instanceof Error ? error.message : String(error);
    }
    expect(reason).toMatch(/not a database/);
    const store = unavailableTelemetryStore(reason);
    expect(() => store.record(priceCall({ catalog, usage: usage(), workspaceHash: null }))).toThrow(/telemetry.db is unavailable: .*not a database/);
    expect(() => store.rollup({ group: "day" })).toThrow(/unavailable/);
  });

  it("is shared: two Cores writing the same telemetry.db see each other's calls", () => {
    const path = join(tempDir(), "telemetry.db");
    const one = open(path);
    const two = open(path);
    one.record(priceCall({ catalog, usage: usage(), workspaceHash: "a".repeat(32) }));
    two.record(priceCall({ catalog, usage: usage({ sessionId: "ses_00000000000000000000000002" }), workspaceHash: "b".repeat(32) }));
    expect(rows(one, { group: "session" }).map((row) => row.key).sort()).toEqual(["ses_00000000000000000000000001", "ses_00000000000000000000000002"]);
    expect(rows(two, { group: "session", workspaceHash: "a".repeat(32) }).map((row) => row.key)).toEqual(["ses_00000000000000000000000001"]);
  });
});

describe("cache health calls", () => {
  it("leaves out titles (the cheap role) and loop checks (negative steps), which have their own prompts", () => {
    const store = open();
    const hash = "a".repeat(32);
    store.record(priceCall({ catalog, usage: usage({ step: 1, at: "2026-09-26T10:00:00.000Z" }), workspaceHash: hash, role: "default" }));
    store.record(priceCall({ catalog, usage: usage({ step: 0, at: "2026-09-26T10:00:01.000Z" }), workspaceHash: hash, role: "cheap" }));
    store.record(priceCall({ catalog, usage: usage({ step: -1, at: "2026-09-26T10:00:02.000Z" }), workspaceHash: hash, role: "cheap" }));
    store.record(priceCall({ catalog, usage: usage({ step: -2, at: "2026-09-26T10:00:03.000Z" }), workspaceHash: hash, role: "default" }));
    store.record(priceCall({ catalog, usage: usage({ step: 2, at: "2026-09-26T10:00:04.000Z" }), workspaceHash: hash, role: "default" }));
    expect(store.recentCalls("ses_00000000000000000000000001", 20)).toHaveLength(2);
    // They still count in usage: loop checks are tagged by role, apart from the turn's own calls.
    expect(rows(store, { group: "role" }).map((row) => [row.key, row.calls])).toEqual(expect.arrayContaining([["default", 3], ["cheap", 2]]));
  });
});

describe("rollups", () => {
  const seed = (store: TelemetryStore) => {
    const calls: Partial<UsageInput>[] = [
      { at: "2026-09-25T09:00:00.000Z", sessionId: "ses_00000000000000000000000001", turnId: "trn_00000000000000000000000001" },
      { at: "2026-09-25T09:05:00.000Z", sessionId: "ses_00000000000000000000000001", turnId: "trn_00000000000000000000000001", step: 2, model: "acme/big" },
      { at: "2026-09-26T15:00:00.000Z", sessionId: "ses_00000000000000000000000002", turnId: "trn_00000000000000000000000002", model: "acme/big", input: 300_000 },
      { at: "2026-09-26T16:00:00.000Z", sessionId: "ses_00000000000000000000000002", turnId: "trn_00000000000000000000000003", model: "acme/unknown" },
    ];
    for (const [index, call] of calls.entries()) {
      const priced = priceCall({ catalog, usage: usage(call), workspaceHash: "a".repeat(32), role: index % 2 === 0 ? "default" : "backend" });
      store.record({ ...priced, specId: index < 3 ? "spec-parser" : null, taskId: index < 2 ? "spec-parser#2.6" : null });
    }
  };

  it("the usage_by_* views and the filtered rollup query agree for every group", () => {
    const store = open();
    seed(store);
    for (const group of UsageGroup.options) {
      const byKey = (list: { key: string }[]) => [...list].sort((a, b) => a.key.localeCompare(b.key));
      expect(byKey(store.view(group))).toEqual(byKey(rows(store, { group })));
      expect(store.view(group).length).toBeGreaterThan(0);
    }
  });

  it("totals line items per group and keeps cache reads and writes separate", () => {
    const store = open();
    seed(store);
    const bySession = rows(store, { group: "session" });
    const one = bySession.find((row) => row.key === "ses_00000000000000000000000001");
    // The session's acme/big call is incomplete (see below).
    expect(one).toMatchObject({ calls: 2, incompleteCalls: 1, tokens: { input: 2000, cacheRead: 8000, cacheWrite5m: 4000, output: 1000, reasoning: 200 } });
    const items = one?.costUsd;
    expect(items && items.input + items.cacheRead + items.cacheWrite5m + items.cacheWrite1h + items.output + items.reasoning).toBeCloseTo(items?.total ?? -1, 12);
    // acme/big has no cache rates: its cache tokens make that call incomplete, not free.
    expect(rows(store, { group: "model" }).find((row) => row.key === "acme/big")).toMatchObject({ calls: 2, incompleteCalls: 2 });
    expect(one?.cacheHitRate).toBeCloseTo(8000 / (2000 + 8000 + 4000), 12);
  });

  it("groups by spec, task, role, turn, and local day, and filters by time and session", () => {
    const store = open();
    seed(store);
    expect(rows(store, { group: "spec" }).map((row) => [row.key, row.calls])).toEqual([["spec-parser", 3]]);
    expect(rows(store, { group: "task" }).map((row) => [row.key, row.calls])).toEqual([["spec-parser#2.6", 2]]);
    expect(rows(store, { group: "role" }).map((row) => row.key).sort()).toEqual(["backend", "default"]);
    expect(rows(store, { group: "turn" }).map((row) => row.key).sort()).toEqual(["trn_00000000000000000000000001", "trn_00000000000000000000000002", "trn_00000000000000000000000003"]);
    const localDay = (iso: string) => {
      const at = new Date(iso);
      return `${at.getFullYear()}-${String(at.getMonth() + 1).padStart(2, "0")}-${String(at.getDate()).padStart(2, "0")}`;
    };
    const days = rows(store, { group: "day" });
    expect(days.map((row) => row.key)).toEqual([...new Set(["2026-09-25T09:00:00.000Z", "2026-09-25T09:05:00.000Z", "2026-09-26T15:00:00.000Z", "2026-09-26T16:00:00.000Z"].map(localDay))].sort());
    expect(rows(store, { group: "session", fromMs: Date.parse("2026-09-26T00:00:00.000Z") }).map((row) => row.key)).toEqual(["ses_00000000000000000000000002"]);
    expect(rows(store, { group: "model", sessionId: "ses_00000000000000000000000002", toMs: Date.parse("2026-09-26T16:00:00.000Z") }).map((row) => row.key)).toEqual(["acme/big"]);
    expect(store.rollup({ group: "session", limit: 1 })).toMatchObject({ rows: [expect.anything()], truncated: true });
    expect(store.rollup({ group: "session", limit: 2 })).toMatchObject({ truncated: false });
  });

  it("the 300K-input call is priced at the cliff for all of its tokens", () => {
    const store = open();
    seed(store);
    const big = rows(store, { group: "turn" }).find((row) => row.key === "trn_00000000000000000000000002");
    // 300,000 uncached input × $4 (the cliff rate, not $2 for the first 200K).
    expect(big?.costUsd.input).toBeCloseTo(1.2, 12);
    expect(big?.costUsd.output).toBeCloseTo((500 * 16) / 1e6, 12);
  });
});

describe("schema", () => {
  it("rejects negative counts and unknown sources at the database, too", () => {
    const store = open();
    const call = priceCall({ catalog, usage: usage(), workspaceHash: null });
    expect(() => store.record({ ...call, tokens: { ...call.tokens, input: -1 } })).toThrow(/constraint/i);
    expect(() => store.record({ ...call, source: "other" as never })).toThrow(/constraint/i);
  });
});
