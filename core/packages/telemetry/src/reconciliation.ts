import { createHash } from "node:crypto";
import { BillingSource, BillingPreview, BillingImport, BillingImports } from "@mermaide/protocol";
import { migrate, openDatabase, type Db } from "@mermaide/storage";
import { z } from "zod";
import { telemetryMigrations } from "./migrations.ts";
import { readBillingRows } from "./billing-csv.ts";
const rowSchema = z.object({ id: z.string(), ts_ms: z.number().int(), workspace_hash: z.string().nullable(), model: z.string(), cost_usd: z.number().nonnegative().nullable(), cost_complete: z.number().int().min(0).max(1), usage_complete: z.number().int().min(0).max(1) });
interface BillingOptions { readonly workspaceHash: string; readonly identity?: (provider: string) => string; readonly clock?: () => number }
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const failure = (message: string) => Object.assign(new Error(message), { code: "conflict" });
export function openBillingStore(path: string, options: BillingOptions) {
  const db = openDatabase(path);
  try { migrate(db, telemetryMigrations); return createBillingStore(db, options); }
  catch (error) { db.close(); throw error; }
}
export function createBillingStore(db: Db, options: BillingOptions) {
  z.string().regex(/^[a-f0-9]{32}$/).parse(options.workspaceHash);
  const clock = options.clock ?? Date.now;
  const preview = (raw: BillingSource): BillingPreview => {
    const input = BillingSource.parse(raw), billing = readBillingRows(input), workspace = input.scope === "workspace" ? options.workspaceHash : null;
    const from = Date.parse(input.from + "T00:00:00Z"), to = Date.parse(input.to + "T00:00:00Z");
    const values: (string | number)[] = [input.provider, from, to]; if (workspace !== null) values.push(workspace);
    const stored = db.prepare(`SELECT id,ts_ms,workspace_hash,model,cost_usd,cost_complete,usage_complete FROM llm_call WHERE provider=? AND ts_ms>=? AND ts_ms<? ${workspace === null ? "" : "AND workspace_hash=?"} ORDER BY ts_ms,rowid LIMIT 100001`).all(...values).map(value => rowSchema.parse(value));
    if (stored.length > 100000) throw new Error("Comparison exceeds 100,000 recorded calls; narrow the billing period.");
    interface Total { nanos: bigint; complete: boolean; calls: number; callIds: string[] }
    const totals = new Map<string, Total>();
    for (const call of stored) {
      const amount = Math.round((call.cost_usd ?? 0) * 1_000_000_000);
      if (!Number.isSafeInteger(amount)) throw new Error("Recorded cost exceeds exact comparison bounds.");
      const day = new Date(call.ts_ms).toISOString().slice(0, 10);
      for (const [date, model] of [[day, call.model], [day, null], [null, call.model], [null, null]]) {
        const key = JSON.stringify([date, model]), total = totals.get(key) ?? { nanos: 0n, complete: true, calls: 0, callIds: [] };
        total.nanos += BigInt(amount); total.complete &&= call.cost_complete === 1 && call.usage_complete === 1 && call.cost_usd !== null;
        total.calls++; if (total.callIds.length < 200) total.callIds.push(call.id); totals.set(key, total);
      }
    }
    const rows = billing.rows.map(group => {
      const total = totals.get(JSON.stringify([group.day, group.model])) ?? { nanos: 0n, complete: true, calls: 0, callIds: [] };
      if (total.nanos > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error("Comparison total exceeds exact bounds.");
      const billed = BigInt(Math.round(group.billedUsd * 1_000_000_000)), difference = total.nanos - billed, absolute = difference < 0n ? -difference : difference, denominator = billed < 0n ? -billed : billed;
      const status = !total.complete || input.basis === "estimated" ? "inconclusive" : denominator === 0n ? absolute === 0n ? "match" : "difference" : absolute * 100n > denominator * 2n ? "difference" : "match";
      return { ...group, computedUsd: Number(total.nanos) / 1_000_000_000, complete: total.complete, calls: total.calls, callIds: total.callIds, omittedCalls: total.calls - total.callIds.length, differenceUsd: Number(difference) / 1_000_000_000, differencePercent: denominator === 0n ? absolute === 0n ? 0 : null : Number(absolute) / Number(denominator) * 100, status };
    });
    const sourceHash = hash(input), approvalHash = hash({ sourceHash, workspace, stored, identity: options.identity?.(input.provider) ?? "" });
    return BillingPreview.parse({ approvalHash, sourceHash, workspaceHash: workspace, provider: input.provider, format: input.format, scope: input.scope, from: input.from, to: input.to, basis: input.basis, granularity: billing.granularity, rows, notices: ["Comparison covers only groups present in the export and recorded Mermaide calls in the selected data directory and scope. Account bills may also include other projects, applications, tools, discounts or credits.", ...(billing.granularity === "period" ? ["This export has no date column; only its confirmed whole period is compared."] : []), ...(input.basis === "estimated" ? ["Estimated export amounts cannot establish a billing discrepancy."] : []), ...(rows.some(row => !row.complete) ? ["Missing usage or prices leave computed totals incomplete; affected comparisons are inconclusive."] : [])] });
  };
  return {
    preview,
    confirm(input: BillingSource, approvalHash: string): BillingImport {
      z.string().regex(/^[a-f0-9]{64}$/).parse(approvalHash);
      return db.transaction(() => {
        const current = preview(input);
        if (current.approvalHash !== approvalHash) throw failure("The billing source, provider or recorded usage changed; inspect a fresh preview before importing.");
        const id = "bil_" + hash({ source: current.sourceHash, approvalHash }).slice(0, 32);
        const existing = db.prepare("SELECT data FROM billing_import WHERE id=?").get(id) as { data: string } | undefined;
        if (existing) return BillingImport.parse(JSON.parse(existing.data));
        const receipt = BillingImport.parse({ ...current, id, importedAt: new Date(clock()).toISOString() });
        db.prepare("INSERT INTO billing_import(id,workspace_hash,imported_ms,data) VALUES(?,?,?,?)").run(id, current.workspaceHash, clock(), JSON.stringify(receipt));
        return receipt;
      }).immediate();
    },
    list() {
      const rows = db.prepare("SELECT data FROM billing_import WHERE workspace_hash IS NULL OR workspace_hash=? ORDER BY imported_ms DESC,rowid DESC LIMIT 101").all(options.workspaceHash) as { data: string }[];
      return BillingImports.parse({ imports: rows.slice(0, 100).map(row => JSON.parse(row.data)), truncated: rows.length > 100 });
    },
    close(): void { db.close(); },
  };
}
