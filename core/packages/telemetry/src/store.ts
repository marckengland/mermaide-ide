import { timeSortableId } from "@mermaide/engine";
import { UsageRow, type UsageGroup, type UsageQuery } from "@mermaide/protocol";
import { guarded, initializeEmptyDatabase, migrate, openDatabase, type Db } from "@mermaide/storage";
import { z } from "zod";
import { LINE_ITEM_KINDS, splitCacheWrites, type CostBreakdown, type LineItemKind, type TokenCounts } from "./cost.ts";
import type { CacheCall } from "./cache-health.ts";
import { AGGREGATES_V1, telemetryMigrations } from "./migrations.ts";

/** One model call to record (R15.2). */
export interface LlmCall {
  readonly at: Date;
  readonly workspaceHash: string | null;
  readonly sessionId: string;
  readonly turnId: string | null;
  readonly step: number | null;
  readonly agentRunId: string | null;
  readonly specId: string | null;
  readonly taskId: string | null;
  readonly role: string | null;
  readonly provider: string;
  readonly model: string;
  readonly tokens: TokenCounts;
  readonly usageComplete: boolean;
  readonly latencyMs: number | null;
  readonly cost: CostBreakdown;
  readonly providerCostUsd: number | null;
  /** The price set the cost came from; null when the call wasn't priced from the catalog. */
  readonly priceSnapshot: { readonly id: string; readonly pricing: string } | null;
  readonly source: "mermaide" | "agent-reported";
  readonly finishReason: string | null;
  readonly raw: unknown;
  readonly filesTouched: readonly string[] | null;
}

/** A stored call, as read back (for receipts, exports, and recomputation). */
export const StoredCall = z.object({
  id: z.string(),
  ts_ms: z.number().int(),
  session_id: z.string(),
  turn_id: z.string().nullable(),
  model: z.string(),
  input_tokens: z.number().int().nullable(),
  cache_read_tokens: z.number().int().nullable(),
  cache_write_5m: z.number().int().nullable(),
  cache_write_1h: z.number().int().nullable(),
  output_tokens: z.number().int().nullable(),
  reasoning_tokens: z.number().int().nullable(),
  latency_ms: z.number().int().nullable(),
  cost_input_usd: z.number().nullable(),
  cost_cache_read_usd: z.number().nullable(),
  cost_cache_write_5m_usd: z.number().nullable(),
  cost_cache_write_1h_usd: z.number().nullable(),
  cost_output_usd: z.number().nullable(),
  cost_reasoning_usd: z.number().nullable(),
  cost_usd: z.number().nullable(),
  cost_basis: z.enum(["catalog", "local", "unpriced"]),
  cost_complete: z.union([z.literal(0), z.literal(1)]),
  usage_complete: z.union([z.literal(0), z.literal(1)]),
  provider_cost_usd: z.number().nullable(),
  price_snapshot_id: z.string().nullable(),
  source: z.enum(["mermaide", "agent-reported"]),
  raw_usage: z.string().nullable(),
});
export type StoredCall = z.infer<typeof StoredCall>;

const SnapshotRow = z.object({ model: z.string(), prices_json: z.string(), captured_ms: z.number().int() });

/** A rollup row as SQLite returns it; parsed at the boundary. */
const AggregateRow = z.object({
  key: z.string(),
  calls: z.number().int(),
  incomplete_calls: z.number().int(),
  input_tokens: z.number().int(),
  cache_read_tokens: z.number().int(),
  cache_write_5m: z.number().int(),
  cache_write_1h: z.number().int(),
  output_tokens: z.number().int(),
  reasoning_tokens: z.number().int(),
  cost_input_usd: z.number(),
  cost_cache_read_usd: z.number(),
  cost_cache_write_5m_usd: z.number(),
  cost_cache_write_1h_usd: z.number(),
  cost_output_usd: z.number(),
  cost_reasoning_usd: z.number(),
  cost_usd: z.number(),
  unpriced_calls: z.number().int(),
  provider_cost_calls: z.number().int(),
  provider_cost_usd: z.number(),
  our_cost_for_provider_cost_calls_usd: z.number(),
  cache_hit_rate: z.number().nullable(),
  first_ms: z.number().int(),
  last_ms: z.number().int(),
});

/** The key column of each rollup; the same expressions the `usage_by_*` views group by. */
export const GROUP_KEYS: { readonly [G in UsageGroup]: { readonly key: string; readonly view: string } } = {
  turn: { key: "turn_id", view: "usage_by_turn" },
  session: { key: "session_id", view: "usage_by_session" },
  spec: { key: "spec_id", view: "usage_by_spec" },
  task: { key: "task_id", view: "usage_by_task" },
  model: { key: "model", view: "usage_by_model" },
  role: { key: "role", view: "usage_by_role" },
  day: { key: "date(ts_ms / 1000, 'unixepoch', 'localtime')", view: "usage_by_day" },
};

const COST_COLUMNS: { readonly [K in LineItemKind]: string } = {
  input: "cost_input_usd",
  cacheRead: "cost_cache_read_usd",
  cacheWrite5m: "cost_cache_write_5m_usd",
  cacheWrite1h: "cost_cache_write_1h_usd",
  output: "cost_output_usd",
  reasoning: "cost_reasoning_usd",
};

export interface RollupFilter {
  readonly group: UsageGroup;
  readonly fromMs?: number;
  readonly toMs?: number;
  readonly sessionId?: string;
  readonly specId?: string;
  readonly taskId?: string;
  readonly workspaceHash?: string;
  readonly limit?: number;
}

export interface Rollup {
  readonly rows: UsageRow[];
  /** More groups matched than the limit. */
  readonly truncated: boolean;
}

export interface TelemetryStore {
  /** Record one call and its price snapshot in one transaction. Returns the call id. */
  record(call: LlmCall): string;
  call(id: string): StoredCall | undefined;
  snapshot(id: string): { readonly model: string; readonly pricing: string; readonly capturedMs: number } | undefined;
  rollup(filter: RollupFilter): Rollup;
  /** A session's last `limit` calls, oldest first, for its cache health. */
  recentCalls(sessionId: string, limit: number): CacheCall[];
  /** Every call in the filter's range as CSV (R15.8), newest first, up to `limit` rows. */
  exportCsv(filter: Omit<RollupFilter, "group">): { readonly csv: string; readonly rows: number; readonly truncated: boolean };
  /** Read a `usage_by_*` view as is (every workspace, all time). */
  view(group: UsageGroup): UsageRow[];
  close(): void;
}

const iso = (ms: number) => new Date(ms).toISOString();

function toUsageRow(value: unknown): UsageRow {
  const row = AggregateRow.parse(value);
  return UsageRow.parse({
    key: row.key,
    calls: row.calls,
    incompleteCalls: row.incomplete_calls,
    unpricedCalls: row.unpriced_calls,
    tokens: { input: row.input_tokens, cacheRead: row.cache_read_tokens, cacheWrite5m: row.cache_write_5m, cacheWrite1h: row.cache_write_1h, output: row.output_tokens, reasoning: row.reasoning_tokens },
    costUsd: {
      input: row.cost_input_usd,
      cacheRead: row.cost_cache_read_usd,
      cacheWrite5m: row.cost_cache_write_5m_usd,
      cacheWrite1h: row.cost_cache_write_1h_usd,
      output: row.cost_output_usd,
      reasoning: row.cost_reasoning_usd,
      total: row.cost_usd,
    },
    providerCost: { calls: row.provider_cost_calls, providerUsd: row.provider_cost_usd, oursUsd: row.our_cost_for_provider_cost_calls_usd },
    // Float rounding can put a ratio a hair outside [0, 1].
    cacheHitRate: row.cache_hit_rate === null ? null : Math.min(1, Math.max(0, row.cache_hit_rate)),
    firstAt: iso(row.first_ms),
    lastAt: iso(row.last_ms),
  });
}

/** Rollup rows by day come in calendar order; every other group by cost, highest first. */
const orderFor = (group: UsageGroup) => (group === "day" ? "key ASC" : "cost_usd DESC, key ASC");

/** Open (creating and migrating if needed) the per-user telemetry.db. Pass ":memory:" in tests. */
export function openTelemetryStore(path: string, options: { readonly clock?: () => number } = {}): TelemetryStore {
  const db = openDatabase(path);
  try {
    if (process.platform === "win32") initializeEmptyDatabase(db, telemetryMigrations);
    else migrate(db, telemetryMigrations);
  } catch (error) {
    db.close();
    throw error;
  }
  return createTelemetryStore(db, options);
}

/** A session-scoped receipt/export includes isolated children; unfiltered rows stay disjoint. */
function addSessionFilter(where: string[], values: (string | number)[], sessionId: string | undefined): void {
  if (sessionId === undefined) return;
  where.push(`session_id IN (WITH RECURSIVE family(id) AS (
    SELECT ? UNION SELECT s.session_id FROM budget_session s JOIN family f ON s.parent_id=f.id
    WHERE s.workspace_hash=llm_call.workspace_hash
  ) SELECT id FROM family)`);
  values.push(sessionId);
}

export function createTelemetryStore(db: Db, options: { readonly clock?: () => number } = {}): TelemetryStore {
  const clock = options.clock ?? Date.now;
  const insertSnapshot = db.prepare("INSERT OR IGNORE INTO price_snapshot (id, model, prices_json, captured_ms) VALUES (?, ?, ?, ?)");
  const insertCall = db.prepare(`INSERT INTO llm_call (
      id, ts_ms, workspace_hash, session_id, turn_id, step, agent_run_id, spec_id, task_id, role, provider, model,
      input_tokens, output_tokens, cache_write_5m, cache_write_1h, cache_read_tokens, reasoning_tokens, latency_ms,
      cost_input_usd, cost_cache_read_usd, cost_cache_write_5m_usd, cost_cache_write_1h_usd, cost_output_usd, cost_reasoning_usd,
      cost_usd, cost_basis, cost_complete, usage_complete, provider_cost_usd, price_snapshot_id, source, finish_reason, raw_usage, files_touched
    ) VALUES (
      @id, @ts_ms, @workspace_hash, @session_id, @turn_id, @step, @agent_run_id, @spec_id, @task_id, @role, @provider, @model,
      @input_tokens, @output_tokens, @cache_write_5m, @cache_write_1h, @cache_read_tokens, @reasoning_tokens, @latency_ms,
      @cost_input_usd, @cost_cache_read_usd, @cost_cache_write_5m_usd, @cost_cache_write_1h_usd, @cost_output_usd, @cost_reasoning_usd,
      @cost_usd, @cost_basis, @cost_complete, @usage_complete, @provider_cost_usd, @price_snapshot_id, @source, @finish_reason, @raw_usage, @files_touched
    )`);
  const byId = db.prepare("SELECT * FROM llm_call WHERE id = ?");
  const snapshotById = db.prepare("SELECT model, prices_json, captured_ms FROM price_snapshot WHERE id = ?");
  const write = db.transaction((call: LlmCall, id: string) => {
    if (call.priceSnapshot) insertSnapshot.run(call.priceSnapshot.id, call.model, call.priceSnapshot.pricing, call.at.getTime());
    const costs: Record<string, number | null> = {};
    for (const kind of LINE_ITEM_KINDS) costs[COST_COLUMNS[kind]] = call.cost.items.find((item) => item.kind === kind)?.usd ?? null;
    const writes = splitCacheWrites(call.tokens);
    insertCall.run({
      id,
      ts_ms: call.at.getTime(),
      workspace_hash: call.workspaceHash,
      session_id: call.sessionId,
      turn_id: call.turnId,
      step: call.step,
      agent_run_id: call.agentRunId,
      spec_id: call.specId,
      task_id: call.taskId,
      role: call.role,
      provider: call.provider,
      model: call.model,
      input_tokens: call.tokens.input,
      output_tokens: call.tokens.output,
      cache_write_5m: writes.fiveMinute,
      cache_write_1h: writes.oneHour,
      cache_read_tokens: call.tokens.cacheRead,
      reasoning_tokens: call.tokens.reasoning,
      latency_ms: call.latencyMs === null ? null : Math.max(0, Math.round(call.latencyMs)),
      ...costs,
      cost_usd: call.cost.usd,
      cost_basis: call.cost.basis,
      cost_complete: call.cost.complete ? 1 : 0,
      usage_complete: call.usageComplete ? 1 : 0,
      provider_cost_usd: call.providerCostUsd,
      price_snapshot_id: call.priceSnapshot?.id ?? null,
      source: call.source,
      finish_reason: call.finishReason,
      raw_usage: call.raw === undefined || call.raw === null ? null : JSON.stringify(call.raw),
      files_touched: call.filesTouched ? JSON.stringify(call.filesTouched) : null,
    });
  });
  const views = new Map(Object.entries(GROUP_KEYS).map(([group, { view }]) => [group, db.prepare(`SELECT * FROM ${view}`)]));
  // Session titles (the `cheap` role) and loop checks (negative steps, task 3.4) are separate prompts
  // with their own cache, so they don't count toward the session's cache health.
  const recent = db.prepare("SELECT ts_ms, model, input_tokens, cache_read_tokens, cache_write_5m, cache_write_1h, latency_ms FROM llm_call WHERE session_id = ? AND role IS NOT 'cheap' AND COALESCE(step, 1) > 0 ORDER BY ts_ms DESC, id DESC LIMIT ?");

  return {
    record(call) {
      const id = `llm_${timeSortableId(clock())}`;
      guarded("record model call", () => write(call, id));
      return id;
    },
    call(id) {
      const row: unknown = guarded("read model call", () => byId.get(id));
      return row === undefined ? undefined : StoredCall.parse(row);
    },
    snapshot(id) {
      const row: unknown = guarded("read price snapshot", () => snapshotById.get(id));
      if (row === undefined) return undefined;
      const parsed = SnapshotRow.parse(row);
      return { model: parsed.model, pricing: parsed.prices_json, capturedMs: parsed.captured_ms };
    },
    rollup(filter) {
      const { key } = GROUP_KEYS[filter.group];
      const where = [`${key} IS NOT NULL`];
      const values: (string | number)[] = [];
      const condition = (sql: string, value: string | number | undefined) => {
        if (value === undefined) return;
        where.push(sql);
        values.push(value);
      };
      condition("ts_ms >= ?", filter.fromMs);
      condition("ts_ms < ?", filter.toMs);
      addSessionFilter(where, values, filter.sessionId);
      condition("spec_id = ?", filter.specId);
      condition("task_id = ?", filter.taskId);
      condition("workspace_hash = ?", filter.workspaceHash);
      const limit = filter.limit ?? 1000;
      // One extra row tells whether the limit cut anything off.
      values.push(limit + 1);
      // Only fixed column names and the frozen aggregate SQL are interpolated; every value is a parameter.
      const selectKey = filter.group === "session" && filter.sessionId !== undefined ? "?" : key;
      if (selectKey === "?") values.unshift(filter.sessionId!);
      const sql = `SELECT ${selectKey} AS key, ${AGGREGATES_V1} FROM llm_call WHERE ${where.join(" AND ")} GROUP BY 1 ORDER BY ${orderFor(filter.group)} LIMIT ?`;
      const rows: unknown[] = guarded("read usage rollup", () => db.prepare(sql).all(...values));
      return { rows: rows.slice(0, limit).map(toUsageRow), truncated: rows.length > limit };
    },
    recentCalls(sessionId, limit) {
      const rows: unknown[] = guarded("read recent calls", () => recent.all(sessionId, limit));
      return rows.map((value) => {
        const row = RecentRow.parse(value);
        return { tsMs: row.ts_ms, model: row.model, input: row.input_tokens, cacheRead: row.cache_read_tokens, cacheWrite5m: row.cache_write_5m, cacheWrite1h: row.cache_write_1h, latencyMs: row.latency_ms };
      }).reverse();
    },
    exportCsv(filter) {
      const where = ["1 = 1"];
      const values: (string | number)[] = [];
      const condition = (sql: string, value: string | number | undefined) => {
        if (value === undefined) return;
        where.push(sql);
        values.push(value);
      };
      condition("ts_ms >= ?", filter.fromMs);
      condition("ts_ms < ?", filter.toMs);
      addSessionFilter(where, values, filter.sessionId);
      condition("workspace_hash = ?", filter.workspaceHash);
      const limit = filter.limit ?? EXPORT_LIMIT;
      values.push(limit + 1);
      const sql = `SELECT ${EXPORT_COLUMNS.join(", ")} FROM llm_call WHERE ${where.join(" AND ")} ORDER BY ts_ms DESC, id DESC LIMIT ?`;
      const rows: unknown[] = guarded("export usage", () => db.prepare(sql).all(...values));
      const kept = rows.slice(0, limit);
      const lines = [EXPORT_COLUMNS.join(","), ...kept.map((row) => EXPORT_COLUMNS.map((column) => csvCell(column === "ts_ms" ? isoOf(prop(row, column)) : prop(row, column))).join(","))];
      return { csv: `${lines.join("\r\n")}\r\n`, rows: kept.length, truncated: rows.length > limit };
    },
    view(group) {
      const statement = views.get(group);
      if (!statement) throw new Error(`No usage view for ${group}`);
      const rows: unknown[] = guarded("read usage view", () => statement.all());
      return rows.map(toUsageRow);
    },
    close: () => db.close(),
  };
}

const RecentRow = z.object({
  ts_ms: z.number().int(),
  model: z.string(),
  input_tokens: z.number().int().nullable(),
  cache_read_tokens: z.number().int().nullable(),
  cache_write_5m: z.number().int().nullable(),
  cache_write_1h: z.number().int().nullable(),
  latency_ms: z.number().int().nullable(),
});

/** The most rows one export returns. */
export const EXPORT_LIMIT = 100_000;

/** CSV columns, in order: one row per model call, cache reads and writes as their own columns. */
export const EXPORT_COLUMNS = [
  "id",
  "ts_ms",
  "workspace_hash",
  "session_id",
  "turn_id",
  "step",
  "agent_run_id",
  "spec_id",
  "task_id",
  "role",
  "provider",
  "model",
  "input_tokens",
  "cache_read_tokens",
  "cache_write_5m",
  "cache_write_1h",
  "output_tokens",
  "reasoning_tokens",
  "latency_ms",
  "cost_input_usd",
  "cost_cache_read_usd",
  "cost_cache_write_5m_usd",
  "cost_cache_write_1h_usd",
  "cost_output_usd",
  "cost_reasoning_usd",
  "cost_usd",
  "cost_basis",
  "cost_complete",
  "usage_complete",
  "provider_cost_usd",
  "price_snapshot_id",
  "source",
  "finish_reason",
] as const;

const prop = (row: unknown, name: string): unknown => (typeof row === "object" && row !== null ? Reflect.get(row, name) : undefined);
const isoOf = (value: unknown): string => (typeof value === "number" ? new Date(value).toISOString() : "");

/**
 * One CSV cell (RFC 4180). Text that a spreadsheet would run as a formula (starting with =, +,
 * -, @, tab, or carriage return) is prefixed with a quote, since model and role names come from
 * config files.
 */
export function csvCell(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "number") return Number.isFinite(value) ? String(value) : "";
  let text = String(value);
  if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`;
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

/** A stored row's token counts, in `TokenCounts` terms, to recompute its cost from its snapshot. */
export function storedTokens(row: StoredCall): TokenCounts {
  const writes = row.cache_write_5m === null && row.cache_write_1h === null ? null : (row.cache_write_5m ?? 0) + (row.cache_write_1h ?? 0);
  return {
    input: row.input_tokens,
    cacheRead: row.cache_read_tokens,
    cacheWrite: writes,
    cacheWrite5m: row.cache_write_1h === null ? null : row.cache_write_5m,
    cacheWrite1h: row.cache_write_1h,
    output: row.output_tokens,
    reasoning: row.reasoning_tokens,
  };
}

/**
 * Stands in for telemetry.db when it can't be opened (corrupt, locked past the timeout, or
 * migrated by a newer Core), so the Core still starts. Every call fails with `reason`; the Core
 * reports each lost usage record, and the usage routes answer 503.
 */
export function unavailableTelemetryStore(reason: string): TelemetryStore {
  const fail = (): never => {
    throw new Error(`telemetry.db is unavailable: ${reason}`);
  };
  return { record: fail, call: fail, snapshot: fail, rollup: fail, recentCalls: fail, exportCsv: fail, view: fail, close: () => undefined };
}

/** Convert a validated `UsageQuery` into a rollup filter. */
export function rollupFilter(query: UsageQuery, workspaceHash: string): RollupFilter {
  return {
    group: query.group,
    limit: query.limit,
    ...(query.from === undefined ? {} : { fromMs: Date.parse(query.from) }),
    ...(query.to === undefined ? {} : { toMs: Date.parse(query.to) }),
    ...(query.session === undefined ? {} : { sessionId: query.session }),
    ...(query.spec === undefined ? {} : { specId: query.spec }),
    ...(query.task === undefined ? {} : { taskId: query.task }),
    ...(query.scope === "workspace" ? { workspaceHash } : {}),
  };
}
