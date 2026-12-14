import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtempSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { migrate, openDatabase } from "@mermaide/storage";
import { telemetryMigrations } from "../src/migrations.ts";
import { openBillingStore } from "../src/reconciliation.ts";
const cleanup: (() => void)[] = [];
afterEach(() => cleanup.splice(0).reverse().forEach(fn => fn()));
const fixture = () => { const root = mkdtempSync(join(tmpdir(), 'billing-process-')); cleanup.push(() => rmSync(root, { recursive: true, force: true })); return join(root, 'telemetry.db'); };
it('concurrent real Core processes confirm one immutable receipt for the same source and ledger', async () => {
  const path = fixture(), workspaceHash = 'a'.repeat(32), store = openBillingStore(path, { workspaceHash }); cleanup.push(() => store.close());
  const source = { format: 'openai' as const, provider: 'acme', from: '2026-11-01', to: '2026-11-02', scope: 'all' as const, basis: 'billed' as const, columns: { date: 'Date', model: 'Model', cost: 'Cost', currency: null }, csv: 'Date,Model,Cost\n2026-11-01,fast,0\n' };
  const approvalHash = store.preview(source).approvalHash;
  const script = `import {openBillingStore} from '@mermaide/telemetry';const s=openBillingStore(process.argv[1],{workspaceHash:process.argv[2]});try{process.stdout.write(s.confirm(JSON.parse(process.argv[3]),process.argv[4]).id)}finally{s.close()}`;
  const results = await Promise.all(Array.from({ length: 4 }, () => promisify(execFile)(process.execPath, ['--input-type=module', '-e', script, path, workspaceHash, JSON.stringify(source), approvalHash])));
  expect(new Set(results.map(result => result.stdout)).size).toBe(1); expect(store.list().imports).toHaveLength(1);
});
it('backs up telemetry migration four and retains historical rows before additive billing migration five', () => {
  const path = fixture(), db = openDatabase(path); migrate(db, telemetryMigrations.filter(item => item.version <= 4));
  db.prepare("INSERT INTO reconciliation(id,provider,period,computed_usd,billed_usd,diff_pct) VALUES('historical','acme','2026-10',1,1,0)").run(); db.close();
  const store = openBillingStore(path, { workspaceHash: 'a'.repeat(32) }); cleanup.push(() => store.close());
  expect(existsSync(path + '.bak-4')).toBe(true);
  const current = openDatabase(path), before = openDatabase(path + '.bak-4');
  try {
    expect(current.prepare("SELECT id FROM reconciliation").get()).toEqual({ id: 'historical' });
    expect(before.prepare("SELECT id FROM reconciliation").get()).toEqual({ id: 'historical' });
    expect(before.prepare("SELECT name FROM sqlite_master WHERE name='billing_import'").get()).toBeUndefined();
    expect(store.list().imports).toEqual([]);
  } finally { current.close(); before.close(); }
});
