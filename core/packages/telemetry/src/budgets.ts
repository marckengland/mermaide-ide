import { createHash, randomUUID } from "node:crypto";
import { migrate, openDatabase, type Db } from "@mermaide/storage";
import { z } from "zod";
import { telemetryMigrations } from "./migrations.ts";

const activeOwners = new Set<string>();
const SCALE = 1_000_000_000;
const MAX_USD = 1_000_000;
const usd = z.number().finite().min(0).max(MAX_USD);
const text = z.string().min(1).max(200);
const scope = z.enum(["session", "spec", "day", "month"]);
const timezone = z.string().max(100).refine(value => {
  try { new Intl.DateTimeFormat("en", { timeZone: value }); return true; } catch { return false; }
}, "Use a valid calendar timezone");
const config = z.object({
  id: text.optional(), scope, scopeRef: text.nullable().optional(), workspaceHash: text.nullable().optional(),
  limitUsd: usd, timezone: timezone.optional(), enabled: z.boolean().optional(),
  expectedRevision: z.number().int().positive().optional(),
}).superRefine((value, ctx) => {
  const scoped = value.scope === "session" || value.scope === "spec";
  if (scoped && (!value.scopeRef || !value.workspaceHash)) ctx.addIssue({ code: "custom", message: "Session/spec limits require a workspace and scope reference" });
  if (!scoped && (value.scopeRef || value.workspaceHash)) ctx.addIssue({ code: "custom", message: "Day/month limits are shared across workspaces" });
});
const attemptSchema = z.object({
  id: text, workspaceHash: text, sessionId: text, specId: text.nullable(),
  role: text, model: text, atMs: z.number().int().nonnegative(),
  projectedUsd: usd.nullable(), reservedUsd: usd.nullable(),
}).strict().refine(value => value.reservedUsd === null || value.projectedUsd === null || value.reservedUsd >= value.projectedUsd, "The reservation must cover its projection");
export type BudgetAttempt = z.infer<typeof attemptSchema>;
export type BudgetConfig = z.input<typeof config>;
export interface BudgetLimit {
  readonly id: string;
  readonly scope: z.infer<typeof scope>;
  readonly scopeRef: string | null;
  readonly workspaceHash: string | null;
  readonly timezone: string;
  readonly limitUsd: number;
  readonly revision: number;
  readonly enabled: boolean;
}
export interface BudgetStatus extends BudgetLimit {
  readonly period: string;
  readonly spentUsd: number;
  readonly reservedUsd: number;
  readonly unresolvedCalls: number;
  readonly breaches: number;
}
export interface BudgetApproval {
  readonly fingerprint: string;
  readonly revisions: Readonly<Record<string, number>>;
}
export class BudgetError extends Error {
  readonly kind: "conflict" | "not_found" | "invalid_input";
  constructor(kind: "conflict" | "not_found" | "invalid_input", message: string) { super(message); this.kind = kind; }
}
export interface BudgetAdmission {
  readonly admitted: boolean;
  readonly tracked: boolean;
  readonly limits: readonly BudgetStatus[];
  readonly warnings: readonly BudgetStatus[];
}
const limitRow = z.object({
  id: text, scope, scope_ref: text.nullable(), workspace_hash: text.nullable(),
  timezone, limit_units: z.number().int().nonnegative().safe(), revision: z.number().int().positive(),
  enabled: z.union([z.literal(0), z.literal(1)]),
});
type LimitRow = z.infer<typeof limitRow>;
const callRow = z.object({
  id: text, fingerprint: text, workspace_hash: text, session_id: text, spec_id: text.nullable(),
  role: text, model: text, at_ms: z.number().int(), projected_units: z.number().nullable(),
  reserved_units: z.number().nullable(), actual_units: z.number().nullable(),
  state: z.enum(["reserved", "dispatched", "released", "unknown", "settled"]), usage_id: z.string().nullable(), overridden: z.number(),
});
const totalsRow = z.object({ spent: z.number().nullable(), reserved: z.number().nullable(), unresolved: z.number(), breaches: z.number() });
const units = (value: number) => Math.ceil(usd.parse(value) * SCALE);
const safeUnits = (value: number) => z.number().int().nonnegative().safe().parse(value);
const nullableUnits = (value: number | null) => value === null ? null : units(value);
const fingerprint = (input: BudgetAttempt) => createHash("sha256").update(JSON.stringify(attemptSchema.parse(input))).digest("hex");
const publicLimit = (row: LimitRow): BudgetLimit => ({ id: row.id, scope: row.scope, scopeRef: row.scope_ref, workspaceHash: row.workspace_hash, timezone: row.timezone, limitUsd: row.limit_units / SCALE, revision: row.revision, enabled: row.enabled === 1 });

const formatters = new Map<string, Intl.DateTimeFormat>();
function calendarDay(atMs: number, zone: string): string {
  let formatter = formatters.get(zone);
  if (!formatter) { formatter = new Intl.DateTimeFormat("en-CA", { timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit" }); formatters.set(zone, formatter); }
  const parts = formatter.formatToParts(atMs);
  const part = (type: string) => parts.find(item => item.type === type)!.value;
  return `${part("year")}-${part("month")}-${part("day")}`;
}
// Find the first instant of a calendar date, including 23/25-hour DST days.
function midnight(day: string, zone: string): number {
  const center = Date.parse(day + "T00:00:00Z");
  let low = center - 2 * 86_400_000, high = center + 2 * 86_400_000;
  while (low < high) {
    const mid = Math.floor((low + high) / 2);
    if (calendarDay(mid, zone) < day) low = mid + 1; else high = mid;
  }
  return low;
}
function period(row: LimitRow, atMs: number): { key: string; from: number; to: number } {
  if (row.scope === "session" || row.scope === "spec") return { key: "all", from: 0, to: Number.MAX_SAFE_INTEGER };
  const day = calendarDay(atMs, row.timezone);
  const first = row.scope === "month" ? day.slice(0, 7) + "-01" : day;
  const next = new Date(first + "T00:00:00Z");
  if (row.scope === "month") next.setUTCMonth(next.getUTCMonth() + 1); else next.setUTCDate(next.getUTCDate() + 1);
  return { key: row.scope === "month" ? day.slice(0, 7) : day, from: midnight(first, row.timezone), to: midnight(next.toISOString().slice(0, 10), row.timezone) };
}
function matches(row: LimitRow, input: Pick<BudgetAttempt, "workspaceHash" | "sessionId" | "specId">, ancestors: readonly string[] = []): boolean {
  return row.scope === "day" || row.scope === "month" ||
    (row.workspace_hash === input.workspaceHash && (row.scope === "session" ? row.scope_ref === input.sessionId || ancestors.includes(row.scope_ref!) : row.scope_ref === input.specId));
}
function filter(row: LimitRow, window: { from: number; to: number }, alias: string): { sql: string; values: (string | number)[] } {
  const values: (string | number)[] = [window.from, window.to];
  let sql = `${alias}.ts_ms >= ? AND ${alias}.ts_ms < ?`;
  if (row.scope === "session" || row.scope === "spec") {
    sql += ` AND ${alias}.workspace_hash = ?`;
    values.push(row.workspace_hash!);
    if (row.scope === "spec") {
      sql += ` AND ${alias}.spec_id = ?`;
      values.push(row.scope_ref!);
    } else {
      sql += ` AND ${alias}.session_id IN (WITH RECURSIVE family(id) AS (
        SELECT ? UNION SELECT s.session_id FROM budget_session s JOIN family f ON s.parent_id=f.id WHERE s.workspace_hash=?
      ) SELECT id FROM family)`;
      values.push(row.scope_ref!, row.workspace_hash!);
    }
  }
  return { sql, values };
}

export function openBudgetStore(path: string, options: { readonly clock?: () => number } = {}): BudgetStore {
  const db = openDatabase(path);
  try { migrate(db, telemetryMigrations); return new BudgetStore(db, options.clock ?? Date.now); }
  catch (error) { db.close(); throw error; }
}

/** Atomic admission ledger shared by every Core using this user's telemetry.db. */
export class BudgetStore {
  readonly db: Db;
  readonly clock: () => number;
  readonly owner = randomUUID();
  constructor(db: Db, clock: () => number = Date.now) {
    this.db = db; this.clock = clock;
    activeOwners.add(this.owner);
    try { this.#recover(); } catch (error) { activeOwners.delete(this.owner); throw error; }
  }

  #recover(): void {
    const owners = this.db.prepare("SELECT DISTINCT owner_id,owner_pid FROM budget_call WHERE state='dispatched'").all();
    for (const raw of owners) {
      const owner = z.object({ owner_id: z.string().nullable(), owner_pid: z.number().int().positive().nullable() }).parse(raw);
      let alive = owner.owner_pid === process.pid && owner.owner_id !== null && activeOwners.has(owner.owner_id);
      if (owner.owner_pid !== null && owner.owner_pid !== process.pid) {
        try { process.kill(owner.owner_pid, 0); alive = true; }
        catch (error) {
          // Permission failures and other uncertain probes must not declare a live Core dead.
          alive = !(error instanceof Error && "code" in error && error.code === "ESRCH");
        }
      }
      if (!alive) this.db.prepare("UPDATE budget_call SET state='unknown' WHERE state='dispatched' AND owner_id IS ? AND owner_pid IS ?").run(owner.owner_id, owner.owner_pid);
    }
  }

  #rows(): LimitRow[] { return this.db.prepare("SELECT * FROM budget_limit ORDER BY id").all().map(row => limitRow.parse(row)); }
  #call(id: string) {
    const row = this.db.prepare("SELECT * FROM budget_call WHERE id = ?").get(text.parse(id));
    if (!row) throw new Error("No such budget reservation");
    return callRow.parse(row);
  }
  #status(row: LimitRow, atMs: number): BudgetStatus {
    const window = period(row, atMs);
    const where = filter(row, window, "c");
    const history = z.object({ spent: z.number().nullable(), unresolved: z.number() }).parse(this.db.prepare(`
      SELECT SUM(c.cost_usd) AS spent, COALESCE(SUM(CASE WHEN c.cost_complete = 0 THEN 1 ELSE 0 END),0) AS unresolved
      FROM llm_call c WHERE ${where.sql} AND NOT EXISTS (
        SELECT 1 FROM budget_allocation a JOIN budget_call b ON b.id = a.call_id
        WHERE a.limit_id = ? AND b.usage_id = c.id
      )`).get(...where.values, row.id) ?? { spent: null, unresolved: 0 });
    const held = totalsRow.parse(this.db.prepare(`
      SELECT SUM(CASE WHEN c.state = 'released' THEN 0 ELSE COALESCE(c.actual_units,0) END) AS spent,
        SUM(CASE WHEN c.state IN ('released','settled') THEN 0 ELSE MAX(COALESCE(c.reserved_units,0)-COALESCE(c.actual_units,0),0) END) AS reserved,
        COALESCE(SUM(CASE WHEN c.state = 'unknown' OR (c.state != 'released' AND c.reserved_units IS NULL) THEN 1 ELSE 0 END),0) AS unresolved,
        COALESCE(SUM(CASE WHEN c.actual_units > c.reserved_units THEN 1 ELSE 0 END),0) AS breaches
      FROM budget_allocation a JOIN budget_call c ON c.id = a.call_id WHERE a.limit_id = ? AND a.period = ?`).get(row.id, window.key));
    const spent = safeUnits((held.spent ?? 0) + (history.spent === null ? 0 : units(history.spent)));
    return { ...publicLimit(row), period: window.key, spentUsd: spent / SCALE, reservedUsd: safeUnits(held.reserved ?? 0) / SCALE, unresolvedCalls: (history.unresolved ?? 0) + held.unresolved, breaches: held.breaches };
  }
  list(): BudgetStatus[] { this.#recover(); return this.#rows().map(row => this.#status(row, this.clock())); }

  recentRoleOutputs(role: string): readonly (number | null)[] {
    return this.db.prepare("SELECT output_tokens FROM llm_call WHERE role = ? ORDER BY ts_ms DESC, id DESC LIMIT 50").pluck().all(text.parse(role)).map(value => z.number().int().nonnegative().nullable().parse(value)).reverse();
  }

  #ancestors(workspace: string, session: string): readonly string[] {
    return this.db.prepare(`WITH RECURSIVE ancestors(id) AS (
      SELECT parent_id FROM budget_session WHERE workspace_hash=? AND session_id=?
      UNION SELECT s.parent_id FROM budget_session s JOIN ancestors a ON s.session_id=a.id WHERE s.workspace_hash=?
    ) SELECT id FROM ancestors`).pluck().all(workspace, session, workspace).map(value => text.parse(value));
  }

  registerParents(workspace: string, session: string, parents: readonly string[]): void {
    text.parse(workspace); text.parse(session);
    if (parents.length > 64 || new Set([session, ...parents]).size !== parents.length + 1) throw new BudgetError("invalid_input", "Session ancestry contains a cycle or is too deep");
    this.db.transaction(() => {
      let child = session;
      for (const parent of parents) {
        text.parse(parent);
        if (this.#ancestors(workspace, parent).includes(child)) throw new BudgetError("invalid_input", "Session ancestry contains a cycle");
        const existing = this.db.prepare("SELECT parent_id FROM budget_session WHERE workspace_hash=? AND session_id=?").pluck().get(workspace, child);
        if (existing !== undefined && existing !== parent) throw new BudgetError("conflict", "A session's parent cannot change");
        this.db.prepare("INSERT OR IGNORE INTO budget_session VALUES (?,?,?)").run(workspace, child, parent);
        child = parent;
      }
      for (const row of this.#rows().filter(row => row.scope === "session" && row.workspace_hash === workspace)) {
        const window = period(row, this.clock()), where = filter(row, window, "c");
        this.db.prepare(`INSERT OR IGNORE INTO budget_allocation SELECT ?, ?, c.id FROM
          (SELECT *,at_ms AS ts_ms FROM budget_call) c WHERE ${where.sql}`).run(row.id, window.key, ...where.values);
      }
    }).immediate();
  }

  registerFamilies(workspace: string, families: readonly { readonly sessionId: string; readonly parents: readonly string[] }[]): void {
    this.db.transaction(() => {
      for (const family of families) this.registerParents(workspace, family.sessionId, family.parents);
    }).immediate();
  }

  #applicableRows(input: Pick<BudgetAttempt, "workspaceHash" | "sessionId" | "specId">, additional: readonly string[]): LimitRow[] {
    const rows = this.#rows(), ancestors = this.#ancestors(input.workspaceHash, input.sessionId);
    if (additional.length > 32 || additional.some(id => !rows.some(row => row.id === id && row.enabled === 1 && row.workspace_hash === input.workspaceHash))) throw new BudgetError("invalid_input", "An additional invocation limit is unavailable");
    return rows.filter(row => row.enabled === 1 && (matches(row, input, ancestors) || additional.includes(row.id)));
  }

  applicable(input: Pick<BudgetAttempt, "workspaceHash" | "sessionId" | "specId">, additional: readonly string[] = []): readonly BudgetLimit[] {
    return this.#applicableRows(input, additional).map(publicLimit);
  }

  configure(input: BudgetConfig): BudgetLimit {
    const value = config.parse(input);
    return this.db.transaction(() => {
      const existing = value.id ? this.#rows().find(row => row.id === value.id) : undefined;
      if (value.id && !existing) throw new BudgetError("not_found", "No such budget limit");
      if (existing && value.expectedRevision !== existing.revision) throw new BudgetError("conflict", "The budget revision changed; reload before saving");
      if (existing && (existing.scope !== value.scope || existing.scope_ref !== (value.scopeRef ?? null) || existing.workspace_hash !== (value.workspaceHash ?? null) || (value.timezone !== undefined && existing.timezone !== value.timezone))) throw new BudgetError("invalid_input", "A budget's scope and timezone are immutable");
      if (!existing && this.#rows().length >= 1000) throw new BudgetError("invalid_input", "At most 1000 budget limits");
      const row: LimitRow = {
        id: existing?.id ?? "budget_" + randomUUID(), scope: value.scope,
        scope_ref: value.scopeRef ?? null, workspace_hash: value.workspaceHash ?? null,
        timezone: value.timezone ?? existing?.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone,
        limit_units: Math.floor(value.limitUsd * SCALE), revision: (existing?.revision ?? 0) + 1, enabled: (value.enabled ?? true) ? 1 : 0,
      };
      this.db.prepare(`INSERT INTO budget_limit VALUES (@id,@scope,@scope_ref,@workspace_hash,@timezone,@limit_units,@revision,@enabled)
        ON CONFLICT(id) DO UPDATE SET limit_units=excluded.limit_units, revision=excluded.revision, enabled=excluded.enabled`).run(row);
      // A new limit also reserves matching work that was admitted before it was configured.
      const window = period(row, this.clock());
      const where = filter(row, window, "c");
      this.db.prepare(`INSERT OR IGNORE INTO budget_allocation SELECT ?, ?, c.id FROM
        (SELECT *, at_ms AS ts_ms FROM budget_call) c WHERE ${where.sql}`).run(row.id, window.key, ...where.values);
      return publicLimit(row);
    }).immediate();
  }

  approval(input: BudgetAttempt, limits: readonly BudgetStatus[]): BudgetApproval {
    return { fingerprint: fingerprint(input), revisions: Object.fromEntries(limits.map(limit => [limit.id, limit.revision])) };
  }

  reserve(raw: BudgetAttempt, approval?: BudgetApproval, additional: readonly string[] = []): BudgetAdmission {
    const input = attemptSchema.parse(raw);
    return this.db.transaction(() => {
      this.#recover();
      if (this.db.prepare("SELECT 1 FROM budget_call WHERE id = ?").get(input.id)) throw new Error("This budget attempt was already reserved");
      const rows = this.#applicableRows(input, additional);
      const limits = rows.map(row => this.#status(row, input.atMs));
      const validApproval = approval?.fingerprint === fingerprint(input) && rows.every(row => approval.revisions[row.id] === row.revision);
      const blocked = limits.some(limit => input.reservedUsd === null || limit.unresolvedCalls > 0 ||
        units(limit.spentUsd) + units(limit.reservedUsd) + units(input.reservedUsd) > Math.floor(limit.limitUsd * SCALE));
      const warnings: BudgetStatus[] = [];
      for (const limit of limits) if (input.projectedUsd !== null && limit.spentUsd + limit.reservedUsd + input.projectedUsd > 0 && limit.spentUsd + limit.reservedUsd + input.projectedUsd >= limit.limitUsd * 0.8) {
        const inserted = this.db.prepare("INSERT OR IGNORE INTO budget_warning VALUES (?,?,?,?)").run(limit.id, limit.revision, limit.period, this.clock());
        if (inserted.changes) warnings.push(limit);
      }
      if (blocked && !validApproval) return { admitted: false, tracked: false, limits, warnings };
      if (!rows.length) return { admitted: true, tracked: false, limits, warnings };
      this.db.prepare(`INSERT INTO budget_call (id,fingerprint,workspace_hash,session_id,spec_id,role,model,at_ms,projected_units,reserved_units,state,overridden,owner_id,owner_pid)
        VALUES (?,?,?,?,?,?,?,?,?,?,'reserved',?,?,?)`).run(input.id, fingerprint(input), input.workspaceHash, input.sessionId, input.specId, input.role, input.model, input.atMs, nullableUnits(input.projectedUsd), nullableUnits(input.reservedUsd), validApproval && blocked ? 1 : 0, this.owner, process.pid);
      for (const limit of limits) this.db.prepare("INSERT INTO budget_allocation VALUES (?,?,?)").run(limit.id, limit.period, input.id);
      return { admitted: true, tracked: true, limits, warnings };
    }).immediate();
  }

  dispatched(id: string): void {
    const changed = this.db.prepare("UPDATE budget_call SET state='dispatched' WHERE id=? AND state='reserved'").run(text.parse(id));
    if (changed.changes !== 1) throw new Error("Budget reservation is not ready to dispatch");
  }
  abandon(id: string): void {
    this.db.prepare("UPDATE budget_call SET state=CASE WHEN state='reserved' THEN 'released' ELSE 'unknown' END WHERE id=? AND state IN ('reserved','dispatched')").run(text.parse(id));
  }
  settle(id: string, result: { readonly usd: number | null; readonly complete: boolean; readonly usageId: string | null }): void {
    // Reservations round up and limits round down. Settled money is quantized to
    // nano-USD; incomplete subtotals round down so an "at least" amount is not overstated.
    const actual = result.usd === null ? null : (result.complete ? Math.round : Math.floor)(usd.parse(result.usd) * SCALE);
    if (result.complete && actual === null) throw new Error("Complete cost requires an amount");
    this.db.transaction(() => {
      const call = this.#call(id);
      if (call.state !== "dispatched" && call.state !== "unknown") throw new Error("Budget reservation was not dispatched or is already settled");
      this.db.prepare("UPDATE budget_call SET actual_units=?, state=?, usage_id=? WHERE id=?").run(actual, result.complete ? "settled" : "unknown", result.usageId, id);
    }).immediate();
  }
  close(): void { activeOwners.delete(this.owner); this.db.close(); }
}
