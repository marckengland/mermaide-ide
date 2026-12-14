import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, expect, it } from "vitest";
import { Catalog } from "@mermaide/catalog";
import type { BillingSource } from "@mermaide/protocol";
import { openTelemetryStore, priceCall, type UsageInput } from "../src/index.ts";
import { openBillingStore } from "../src/reconciliation.ts";
const cleanup: (() => void)[] = [];
afterEach(() => { for (const fn of cleanup.splice(0).reverse()) fn(); });
const catalog = new Catalog({ bundled: { version: 1, providers: { acme: { sdk: "openai-compatible" } }, models: { "acme/fast": { price: { input: 1, output: 1 } } } } });
function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'billing-reconcile-')); cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const path = join(root, 'telemetry.db'), telemetry = openTelemetryStore(path); cleanup.push(() => telemetry.close());
  const store = openBillingStore(path, { workspaceHash: 'a'.repeat(32) }); cleanup.push(() => store.close());
  const record = (usd: number, workspaceHash = 'a'.repeat(32), missingInput = false) => {
    const usage: UsageInput = { at: '2026-11-01T10:00:00.000Z', sessionId: 'ses_00000000000000000000000001', turnId: 'trn_00000000000000000000000001', step: 1, model: 'acme/fast', provider: 'acme', input: missingInput ? null : Math.round(usd * 1_000_000), output: missingInput ? Math.round(usd * 1_000_000) : 0, cacheRead: 0, cacheWrite: 0, cacheWrite5m: 0, cacheWrite1h: 0, reasoning: 0, finishReason: 'stop', incomplete: missingInput, latencyMs: 10, providerCostUsd: null, raw: { private_canary: 'not-in-billing-receipt' } };
    return telemetry.record(priceCall({ catalog, usage, workspaceHash }));
  };
  return { root, path, telemetry, store, record };
}
function source(amount: string, overrides: Partial<BillingSource> = {}): BillingSource { return { format: 'anthropic', provider: 'acme', scope: 'all', from: '2026-11-01', to: '2026-11-02', basis: 'billed', columns: { date: 'Date', model: 'Model', cost: 'Cost', currency: 'Currency' }, csv: `Date,Model,Cost,Currency,Private\n2026-11-01,fast,${amount},USD,private-export-canary\n`, ...overrides }; }
it.each([{ billed: '100', computed: 102, status: 'match', percent: 2 }, { billed: '100', computed: 102.01, status: 'difference', percent: 2.01 }, { billed: '0', computed: 1, status: 'difference', percent: null }, { billed: '0', computed: 0, status: 'match', percent: 0 }])('compares the exact two-percent and zero boundaries: $billed/$computed', value => {
  const h = fixture(); if (value.computed) h.record(value.computed);
  const preview = h.store.preview(source(value.billed));
  expect(preview.rows[0]).toMatchObject({ status: value.status, computedUsd: value.computed, billedUsd: Number(value.billed), differencePercent: value.percent, complete: true });
});
it('compares all-project and workspace scopes separately and identifies the recorded calls', () => {
  const h = fixture(), first = h.record(1), other = h.record(2, 'b'.repeat(32));
  expect(h.store.preview(source('3')).rows[0]).toMatchObject({ computedUsd: 3, status: 'match', calls: 2, callIds: [first, other] });
  expect(h.store.preview(source('3', { scope: 'workspace' })).rows[0]).toMatchObject({ computedUsd: 1, status: 'difference', calls: 1, callIds: [first] });
});
it('keeps missing usage and estimated exports inconclusive without mutating original usage', () => {
  const h = fixture(), id = h.record(0.5, undefined, true), before = h.telemetry.call(id);
  const preview = h.store.preview(source('1'));
  expect(preview.rows[0]).toMatchObject({ computedUsd: 0.5, complete: false, status: 'inconclusive' });
  expect(h.store.preview(source('1', { basis: 'estimated' })).rows[0]?.status).toBe('inconclusive');
  h.store.confirm(source('1'), preview.approvalHash);
  expect(h.telemetry.call(id)).toEqual(before);
});
it('refuses stale approval, preserves atomicity, and deduplicates a confirmed source/ledger snapshot after reopening', () => {
  const h = fixture(); h.record(1); const input = source('1'), stale = h.store.preview(input); h.record(1);
  expect(() => h.store.confirm(input, stale.approvalHash)).toThrow(/changed|stale/i); expect(h.store.list().imports).toEqual([]);
  const current = h.store.preview(input), saved = h.store.confirm(input, current.approvalHash);
  expect(h.store.confirm(input, current.approvalHash)).toEqual(saved);
  const reopened = openBillingStore(h.path, { workspaceHash: 'a'.repeat(32) }); cleanup.push(() => reopened.close());
  expect(reopened.list().imports).toEqual([saved]);
  expect(JSON.stringify(saved)).not.toContain('private-export-canary'); expect(JSON.stringify(saved)).not.toContain('not-in-billing-receipt');
});
