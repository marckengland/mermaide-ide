import type { Migration } from "@mermaide/storage";

/**
 * The rollup columns of every `usage_by_*` view, also used by filtered rollup queries so the
 * two can't drift (a test checks they agree). Frozen with migration 1: to change the views,
 * add AGGREGATES_V2 and a migration that recreates them.
 * Token sums read 0 when nothing was reported; `incomplete_calls` says how many rows that hides,
 * and `unpriced_calls` how many have no cost at all. The provider-cost columns compare the
 * provider's own figure with ours over the same calls. The cache hit rate leaves out calls whose
 * provider didn't report cache reads, since their cached tokens are inside `input`.
 */
export const AGGREGATES_V1 = `
  COUNT(*) AS calls,
  SUM(CASE WHEN cost_complete = 0 OR usage_complete = 0 THEN 1 ELSE 0 END) AS incomplete_calls,
  COALESCE(SUM(input_tokens), 0) AS input_tokens,
  COALESCE(SUM(cache_read_tokens), 0) AS cache_read_tokens,
  COALESCE(SUM(cache_write_5m), 0) AS cache_write_5m,
  COALESCE(SUM(cache_write_1h), 0) AS cache_write_1h,
  COALESCE(SUM(output_tokens), 0) AS output_tokens,
  COALESCE(SUM(reasoning_tokens), 0) AS reasoning_tokens,
  TOTAL(cost_input_usd) AS cost_input_usd,
  TOTAL(cost_cache_read_usd) AS cost_cache_read_usd,
  TOTAL(cost_cache_write_5m_usd) AS cost_cache_write_5m_usd,
  TOTAL(cost_cache_write_1h_usd) AS cost_cache_write_1h_usd,
  TOTAL(cost_output_usd) AS cost_output_usd,
  TOTAL(cost_reasoning_usd) AS cost_reasoning_usd,
  TOTAL(cost_usd) AS cost_usd,
  SUM(CASE WHEN cost_usd IS NULL THEN 1 ELSE 0 END) AS unpriced_calls,
  SUM(CASE WHEN provider_cost_usd IS NOT NULL THEN 1 ELSE 0 END) AS provider_cost_calls,
  TOTAL(provider_cost_usd) AS provider_cost_usd,
  TOTAL(CASE WHEN provider_cost_usd IS NOT NULL THEN cost_usd END) AS our_cost_for_provider_cost_calls_usd,
  TOTAL(cache_read_tokens)
    / NULLIF(TOTAL(CASE WHEN cache_read_tokens IS NOT NULL THEN COALESCE(input_tokens, 0) + cache_read_tokens + COALESCE(cache_write_5m, 0) + COALESCE(cache_write_1h, 0) END), 0) AS cache_hit_rate,
  MIN(ts_ms) AS first_ms,
  MAX(ts_ms) AS last_ms`;

/**
 * telemetry.db migrations (design: "Telemetry, usage, and budgets"). One database per user,
 * shared by every Core, in `<data>/telemetry.db`. Plain SQL, like the workspace database.
 * Never edit a released migration; add a new one.
 */
export const telemetryMigrations: readonly Migration[] = [
  {
    version: 1,
    name: "telemetry",
    sql: `
      -- Every price set a call was priced with, stored once (R12.3). prices_json is
      -- catalog snapshotPricing(): { price, cliffs, schedule } as canonical JSON.
      CREATE TABLE price_snapshot (
        id          TEXT PRIMARY KEY,
        model       TEXT NOT NULL,
        prices_json TEXT NOT NULL,
        captured_ms INTEGER NOT NULL
      ) STRICT;

      -- One row per model call (R15.2). Token counts follow UsageRecord: input is uncached input,
      -- output includes reasoning, NULL means the provider didn't report it. cache_write_5m
      -- includes cache writes reported without a TTL. The cost_*_usd columns are the line items
      -- (R15.3); cost_usd is their sum, NULL when nothing could be priced, and a lower bound
      -- when cost_complete = 0. task_id is unique across specs (the spec runner sets it).
      CREATE TABLE llm_call (
        id                      TEXT PRIMARY KEY,
        ts_ms                   INTEGER NOT NULL,
        workspace_hash          TEXT,
        session_id              TEXT NOT NULL,
        turn_id                 TEXT,
        step                    INTEGER,
        agent_run_id            TEXT,
        spec_id                 TEXT,
        task_id                 TEXT,
        role                    TEXT,
        provider                TEXT NOT NULL,
        model                   TEXT NOT NULL,
        input_tokens            INTEGER CHECK (input_tokens >= 0),
        output_tokens           INTEGER CHECK (output_tokens >= 0),
        cache_write_5m          INTEGER CHECK (cache_write_5m >= 0),
        cache_write_1h          INTEGER CHECK (cache_write_1h >= 0),
        cache_read_tokens       INTEGER CHECK (cache_read_tokens >= 0),
        reasoning_tokens        INTEGER CHECK (reasoning_tokens >= 0),
        latency_ms              INTEGER CHECK (latency_ms >= 0),
        cost_input_usd          REAL CHECK (cost_input_usd >= 0),
        cost_cache_read_usd     REAL CHECK (cost_cache_read_usd >= 0),
        cost_cache_write_5m_usd REAL CHECK (cost_cache_write_5m_usd >= 0),
        cost_cache_write_1h_usd REAL CHECK (cost_cache_write_1h_usd >= 0),
        cost_output_usd         REAL CHECK (cost_output_usd >= 0),
        cost_reasoning_usd      REAL CHECK (cost_reasoning_usd >= 0),
        cost_usd                REAL CHECK (cost_usd >= 0),
        cost_basis              TEXT NOT NULL CHECK (cost_basis IN ('catalog', 'local', 'unpriced')),
        cost_complete           INTEGER NOT NULL CHECK (cost_complete IN (0, 1)),
        usage_complete          INTEGER NOT NULL CHECK (usage_complete IN (0, 1)),
        provider_cost_usd       REAL,
        price_snapshot_id       TEXT REFERENCES price_snapshot (id),
        source                  TEXT NOT NULL CHECK (source IN ('mermaide', 'agent-reported')),
        finish_reason           TEXT,
        raw_usage               TEXT,
        files_touched           TEXT
      ) STRICT;
      CREATE INDEX llm_call_ts ON llm_call (ts_ms);
      CREATE INDEX llm_call_session ON llm_call (session_id, ts_ms);
      CREATE INDEX llm_call_turn ON llm_call (turn_id);
      CREATE INDEX llm_call_spec ON llm_call (spec_id) WHERE spec_id IS NOT NULL;
      CREATE INDEX llm_call_task ON llm_call (task_id) WHERE task_id IS NOT NULL;
      CREATE INDEX llm_call_model ON llm_call (model, ts_ms);

      CREATE TABLE router_decision (
        id                TEXT PRIMARY KEY,
        llm_call_id       TEXT UNIQUE REFERENCES llm_call (id),
        reason            TEXT NOT NULL,
        est_cost_usd      REAL,
        alternatives_json TEXT
      ) STRICT;

      CREATE TABLE scorecard (
        model      TEXT NOT NULL,
        task_class TEXT NOT NULL,
        attempts   INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
        passes     INTEGER NOT NULL DEFAULT 0 CHECK (passes >= 0),
        overrides  INTEGER NOT NULL DEFAULT 0 CHECK (overrides >= 0),
        agree      INTEGER NOT NULL DEFAULT 0 CHECK (agree >= 0),
        samples    INTEGER NOT NULL DEFAULT 0 CHECK (samples >= 0),
        PRIMARY KEY (model, task_class)
      ) STRICT;

      CREATE TABLE budget (
        id        TEXT PRIMARY KEY,
        scope     TEXT NOT NULL CHECK (scope IN ('session', 'spec', 'day', 'month')),
        scope_ref TEXT,
        limit_usd REAL NOT NULL CHECK (limit_usd >= 0),
        period    TEXT
      ) STRICT;

      CREATE TABLE budget_event (
        id        TEXT PRIMARY KEY,
        budget_id TEXT NOT NULL REFERENCES budget (id),
        ts_ms     INTEGER NOT NULL,
        kind      TEXT NOT NULL,
        spent_usd REAL NOT NULL
      ) STRICT;
      CREATE INDEX budget_event_budget ON budget_event (budget_id, ts_ms);

      CREATE TABLE reconciliation (
        id           TEXT PRIMARY KEY,
        provider     TEXT NOT NULL,
        period       TEXT NOT NULL,
        computed_usd REAL NOT NULL,
        billed_usd   REAL NOT NULL,
        diff_pct     REAL NOT NULL
      ) STRICT;

      -- Rollups (R15.5). Every view has the same columns after its key. cache_hit_rate is
      -- cache reads over all input of the calls that report cache reads (R15.6), NULL without any.
      CREATE VIEW usage_by_turn AS
        SELECT turn_id AS key, ${AGGREGATES_V1} FROM llm_call WHERE turn_id IS NOT NULL GROUP BY turn_id;
      CREATE VIEW usage_by_session AS
        SELECT session_id AS key, ${AGGREGATES_V1} FROM llm_call GROUP BY session_id;
      CREATE VIEW usage_by_spec AS
        SELECT spec_id AS key, ${AGGREGATES_V1} FROM llm_call WHERE spec_id IS NOT NULL GROUP BY spec_id;
      CREATE VIEW usage_by_task AS
        SELECT task_id AS key, ${AGGREGATES_V1} FROM llm_call WHERE task_id IS NOT NULL GROUP BY task_id;
      CREATE VIEW usage_by_model AS
        SELECT model AS key, ${AGGREGATES_V1} FROM llm_call GROUP BY model;
      CREATE VIEW usage_by_role AS
        SELECT role AS key, ${AGGREGATES_V1} FROM llm_call WHERE role IS NOT NULL GROUP BY role;
      CREATE VIEW usage_by_day AS
        SELECT date(ts_ms / 1000, 'unixepoch', 'localtime') AS key, ${AGGREGATES_V1} FROM llm_call GROUP BY key;
    `,
  },
  {
    version: 2,
    name: "budget_reservations",
    sql: `
      -- Migration 1's unused budget tables remain readable by older tooling.
      -- Amounts below use integer nano-USD; NULL always means unknown.
      CREATE TABLE budget_limit (
        id TEXT PRIMARY KEY,
        scope TEXT NOT NULL CHECK(scope IN ('session','spec','day','month')),
        scope_ref TEXT,
        workspace_hash TEXT,
        timezone TEXT NOT NULL,
        limit_units INTEGER NOT NULL CHECK(limit_units >= 0),
        revision INTEGER NOT NULL CHECK(revision > 0),
        enabled INTEGER NOT NULL CHECK(enabled IN (0,1))
      ) STRICT;
      CREATE UNIQUE INDEX budget_limit_scope ON budget_limit
        (scope, COALESCE(scope_ref,''), COALESCE(workspace_hash,''));
      CREATE TABLE budget_session (
        workspace_hash TEXT NOT NULL,
        session_id TEXT NOT NULL,
        parent_id TEXT NOT NULL,
        PRIMARY KEY(workspace_hash,session_id),
        CHECK(session_id != parent_id)
      ) STRICT;
      CREATE INDEX budget_session_parent ON budget_session(workspace_hash,parent_id);
      CREATE TABLE budget_call (
        id TEXT PRIMARY KEY,
        fingerprint TEXT NOT NULL,
        workspace_hash TEXT NOT NULL,
        session_id TEXT NOT NULL,
        spec_id TEXT,
        role TEXT NOT NULL,
        model TEXT NOT NULL,
        at_ms INTEGER NOT NULL,
        projected_units INTEGER,
        reserved_units INTEGER,
        actual_units INTEGER,
        state TEXT NOT NULL CHECK(state IN ('reserved','dispatched','released','unknown','settled')),
        usage_id TEXT UNIQUE REFERENCES llm_call(id),
        overridden INTEGER NOT NULL CHECK(overridden IN (0,1))
      ) STRICT;
      CREATE INDEX budget_call_at ON budget_call(at_ms);
      CREATE INDEX budget_call_session ON budget_call(workspace_hash,session_id);
      CREATE INDEX budget_call_spec ON budget_call(workspace_hash,spec_id);
      CREATE TABLE budget_allocation (
        limit_id TEXT NOT NULL REFERENCES budget_limit(id),
        period TEXT NOT NULL,
        call_id TEXT NOT NULL REFERENCES budget_call(id),
        PRIMARY KEY(limit_id,period,call_id)
      ) STRICT;
      CREATE TABLE budget_warning (
        limit_id TEXT NOT NULL REFERENCES budget_limit(id),
        revision INTEGER NOT NULL,
        period TEXT NOT NULL,
        at_ms INTEGER NOT NULL,
        PRIMARY KEY(limit_id,revision,period)
      ) STRICT;
    `,
  },
  {
    version: 3,
    name: "budget_dispatch_owners",
    sql: `
      ALTER TABLE budget_call ADD COLUMN owner_id TEXT;
      ALTER TABLE budget_call ADD COLUMN owner_pid INTEGER CHECK(owner_pid > 0);
      CREATE INDEX budget_call_pending_owner ON budget_call(owner_pid,owner_id) WHERE state='dispatched';
    `,
  },
  {
    version: 4,
    name: "decision_service",
    sql: `
      CREATE TABLE decision_setting (
        workspace_hash TEXT NOT NULL, point TEXT NOT NULL,
        mode TEXT NOT NULL CHECK(mode IN ('off','shadow','on')),
        timeout_ms INTEGER NOT NULL CHECK(timeout_ms BETWEEN 1 AND 10000),
        revision INTEGER NOT NULL CHECK(revision > 0),
        PRIMARY KEY(workspace_hash,point)
      ) STRICT;
      CREATE TABLE decision (
        id TEXT PRIMARY KEY, workspace_hash TEXT NOT NULL,
        session_id TEXT NOT NULL, turn_id TEXT NOT NULL, message_id TEXT,
        point TEXT NOT NULL, backend TEXT NOT NULL, model TEXT, backend_identity TEXT,
        at_ms INTEGER NOT NULL, schema_hash TEXT NOT NULL,
        failed INTEGER NOT NULL CHECK(failed IN (0,1)), record_json TEXT NOT NULL
      ) STRICT;
      CREATE INDEX decision_workspace_at ON decision(workspace_hash,at_ms DESC,id DESC);
      CREATE INDEX decision_point_at ON decision(workspace_hash,point,at_ms DESC,id DESC);
      CREATE INDEX decision_message ON decision(workspace_hash,session_id,message_id);
      CREATE TABLE decision_question (
        decision_id TEXT NOT NULL REFERENCES decision(id), question_id TEXT NOT NULL,
        type TEXT NOT NULL CHECK(type IN ('yesno','choice','score')),
        prediction_json TEXT, fallback_json TEXT NOT NULL,
        probabilities_json TEXT, confidence REAL CHECK(confidence BETWEEN 0 AND 1),
        probability_source TEXT CHECK(probability_source IN ('stated','token-logprobs','backend')),
        PRIMARY KEY(decision_id,question_id)
      ) STRICT;
      CREATE TABLE decision_feedback (
        decision_id TEXT NOT NULL, question_id TEXT NOT NULL,
        source TEXT NOT NULL CHECK(source IN ('user','outcome')),
        verdict INTEGER CHECK(verdict IN (0,1)), correct_label TEXT,
        revision INTEGER NOT NULL CHECK(revision > 0), at_ms INTEGER NOT NULL,
        PRIMARY KEY(decision_id,question_id,source),
        FOREIGN KEY(decision_id,question_id) REFERENCES decision_question(decision_id,question_id)
      ) STRICT;
      CREATE TABLE decision_temperature (
        workspace_hash TEXT NOT NULL, point TEXT NOT NULL, backend TEXT NOT NULL, model TEXT NOT NULL,
        backend_identity TEXT NOT NULL, probability_source TEXT NOT NULL,
        question_id TEXT NOT NULL, schema_hash TEXT NOT NULL, dataset_hash TEXT NOT NULL,
        fit_json TEXT NOT NULL, at_ms INTEGER NOT NULL,
        PRIMARY KEY(workspace_hash,point,backend,model,backend_identity,probability_source,question_id,schema_hash)
      ) STRICT;
    `,
  },
  {
    version: 5,
    name: "billing_reconciliation",
    sql: `
      CREATE TABLE billing_import (
        id TEXT PRIMARY KEY, workspace_hash TEXT,
        imported_ms INTEGER NOT NULL, data TEXT NOT NULL CHECK(json_valid(data))
      ) STRICT;
      CREATE INDEX billing_import_scope ON billing_import(workspace_hash,imported_ms);
      CREATE TABLE provider_rate_observation (
        model TEXT NOT NULL, provider_identity TEXT NOT NULL, model_identity TEXT NOT NULL,
        observed_ms INTEGER NOT NULL, data TEXT NOT NULL CHECK(json_valid(data)),
        PRIMARY KEY(model,provider_identity,model_identity)
      ) STRICT;
      CREATE INDEX provider_rate_profile ON provider_rate_observation(provider_identity,observed_ms);
      CREATE TABLE provider_balance_observation (
        provider TEXT NOT NULL, identity TEXT NOT NULL, observed_ms INTEGER NOT NULL,
        data TEXT NOT NULL CHECK(json_valid(data)), PRIMARY KEY(provider,identity)
      ) STRICT;
      CREATE TABLE billing_configuration (
        workspace_hash TEXT PRIMARY KEY, revision INTEGER NOT NULL, data TEXT NOT NULL CHECK(json_valid(data))
      ) STRICT;
    `,
  },
  {
    version: 6,
    name: "decision_application_rejections",
    sql: `
      CREATE TABLE decision_application_rejection (
        decision_id TEXT PRIMARY KEY REFERENCES decision(id),
        workspace_hash TEXT NOT NULL,
        reason TEXT NOT NULL CHECK(reason IN ('cancelled','local_only')),
        at_ms INTEGER NOT NULL
      ) STRICT;
    `,
  },
];
