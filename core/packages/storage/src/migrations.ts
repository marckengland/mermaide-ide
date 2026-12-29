import { randomBytes } from "node:crypto";
import { chmodSync, readdirSync, renameSync, rmSync } from "node:fs";
import path from "node:path";
import type { Db } from "./database.ts";
import { ensureWindowsPrivateDirectory, verifyExistingWindowsPrivateFile, verifyWindowsPrivatePath, writeWindowsPrivateFile } from "./windows-privacy.ts";

export interface Migration {
  /** Starts at 1 and increases by one. Never renumber or edit a released migration. */
  readonly version: number;
  readonly name: string;
  readonly sql: string;
}

/** Core database migrations, as plain SQL. */
export const coreMigrations: readonly Migration[] = [
  {
    version: 1,
    name: "sessions",
    sql: `
      CREATE TABLE sessions (
        id          TEXT PRIMARY KEY,
        title       TEXT NOT NULL,
        type        TEXT NOT NULL,
        mode        TEXT NOT NULL,
        status      TEXT NOT NULL,
        created_at  TEXT NOT NULL,
        updated_at  TEXT NOT NULL
      ) STRICT;
      CREATE INDEX sessions_created_at ON sessions (created_at DESC);
    `,
  },
  {
    version: 2,
    name: "turns",
    // Write-ahead turn state (design: "Turn state machine and crash safety").
    // A tool call's status is set to 'running' before the tool starts, so after a crash
    // 'pending' means "never started" and 'running' means "may have run".
    sql: `
      CREATE TABLE turns (
        id                  TEXT PRIMARY KEY,
        session_id          TEXT NOT NULL REFERENCES sessions (id),
        ordinal             INTEGER NOT NULL,
        state               TEXT NOT NULL,
        prompt              TEXT NOT NULL,
        operation_key       TEXT,
        request_fingerprint TEXT NOT NULL,
        step                INTEGER NOT NULL DEFAULT 0,
        error               TEXT,
        created_at          TEXT NOT NULL,
        updated_at          TEXT NOT NULL,
        ended_at            TEXT,
        UNIQUE (session_id, ordinal),
        UNIQUE (session_id, operation_key)
      ) STRICT;
      CREATE INDEX turns_state ON turns (state);

      CREATE TABLE turn_transitions (
        turn_id    TEXT NOT NULL REFERENCES turns (id),
        seq        INTEGER NOT NULL,
        from_state TEXT,
        to_state   TEXT NOT NULL,
        reason     TEXT,
        at         TEXT NOT NULL,
        PRIMARY KEY (turn_id, seq)
      ) STRICT;

      CREATE TABLE messages (
        session_id TEXT NOT NULL REFERENCES sessions (id),
        ordinal    INTEGER NOT NULL,
        turn_id    TEXT NOT NULL REFERENCES turns (id),
        role       TEXT NOT NULL,
        content    TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY (session_id, ordinal)
      ) STRICT;
      CREATE INDEX messages_turn ON messages (turn_id);

      CREATE TABLE tool_calls (
        id               TEXT PRIMARY KEY,
        turn_id          TEXT NOT NULL REFERENCES turns (id),
        step             INTEGER NOT NULL,
        position         INTEGER NOT NULL,
        provider_call_id TEXT NOT NULL,
        name             TEXT NOT NULL,
        args             TEXT NOT NULL,
        effect           TEXT NOT NULL,
        idempotency_key  TEXT NOT NULL UNIQUE,
        status           TEXT NOT NULL,
        output           TEXT,
        is_error         INTEGER,
        edited_files     TEXT NOT NULL DEFAULT '[]',
        created_at       TEXT NOT NULL,
        started_at       TEXT,
        ended_at         TEXT,
        UNIQUE (turn_id, step, position)
      ) STRICT;

      CREATE TABLE approvals (
        id           TEXT PRIMARY KEY,
        tool_call_id TEXT NOT NULL UNIQUE REFERENCES tool_calls (id),
        turn_id      TEXT NOT NULL REFERENCES turns (id),
        created_at   TEXT NOT NULL
      ) STRICT;
      CREATE INDEX approvals_turn ON approvals (turn_id);
    `,
  },
  {
    version: 3,
    name: "price_snapshots",
    // Every price set a call was priced with, so its cost can be recomputed exactly later (R12.3).
    sql: `
      CREATE TABLE price_snapshots (
        id         TEXT PRIMARY KEY,
        model      TEXT NOT NULL,
        pricing    TEXT NOT NULL,
        created_at TEXT NOT NULL
      ) STRICT;
    `,
  },
  {
    version: 4,
    name: "move_price_snapshots",
    // Price snapshots belong with the calls they price, in the per-user telemetry.db (task 2.6).
    // Nothing was ever written here in a release.
    sql: `DROP TABLE price_snapshots;`,
  },
  {
    version: 5,
    name: "session_controls",
    // Task 3.2: session titles, pins, and what a session's turns run with (R2.10, R2.11, R9.3);
    // references and images on a turn's prompt (R2.6); steering messages (R2.9); and the search
    // index over prompts, replies, and steering text (R2.11). The index is filled from what's
    // already stored.
    sql: `
      ALTER TABLE sessions ADD COLUMN title_source TEXT NOT NULL DEFAULT 'default';
      ALTER TABLE sessions ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE sessions ADD COLUMN model TEXT;
      ALTER TABLE sessions ADD COLUMN effort TEXT;
      ALTER TABLE sessions ADD COLUMN agent TEXT NOT NULL DEFAULT 'build';
      UPDATE sessions SET title_source = 'user' WHERE title <> 'New session';

      ALTER TABLE turns ADD COLUMN agent TEXT NOT NULL DEFAULT 'build';
      ALTER TABLE turns ADD COLUMN model TEXT;
      ALTER TABLE turns ADD COLUMN effort TEXT;
      ALTER TABLE turns ADD COLUMN attachments TEXT NOT NULL DEFAULT '[]';

      CREATE TABLE steers (
        id            TEXT PRIMARY KEY,
        session_id    TEXT NOT NULL REFERENCES sessions (id),
        turn_id       TEXT NOT NULL REFERENCES turns (id),
        text          TEXT NOT NULL,
        status        TEXT NOT NULL,
        operation_key TEXT,
        step          INTEGER,
        created_at    TEXT NOT NULL,
        updated_at    TEXT NOT NULL,
        UNIQUE (session_id, operation_key)
      ) STRICT;
      CREATE INDEX steers_turn ON steers (turn_id, status);

      CREATE VIRTUAL TABLE message_search USING fts5(
        text,
        session_id UNINDEXED,
        turn_id UNINDEXED,
        role UNINDEXED,
        tokenize = 'unicode61 remove_diacritics 2'
      );
      INSERT INTO message_search (text, session_id, turn_id, role)
        SELECT prompt, session_id, id, 'user' FROM turns;
      INSERT INTO message_search (text, session_id, turn_id, role)
        SELECT group_concat(json_extract(part.value, '$.text'), char(10)), m.session_id, m.turn_id, 'assistant'
        FROM messages AS m, json_each(m.content) AS part
        WHERE m.role = 'assistant' AND json_extract(part.value, '$.type') = 'text'
        GROUP BY m.session_id, m.ordinal;
    `,
  },
  {
    version: 6,
    name: "attention",
    // Task 3.3: one attention card per question, permission ask, Supervised review, budget pause,
    // or hook ask (R2.12). Stored so a card survives a restart and is answered once, from any
    // surface. `source` names what raised it (an approval, a question call, a review, or the
    // producer's own key), so the same ask is never raised twice.
    sql: `
      CREATE TABLE attention (
        id          TEXT PRIMARY KEY,
        session_id  TEXT NOT NULL REFERENCES sessions (id),
        turn_id     TEXT REFERENCES turns (id),
        kind        TEXT NOT NULL,
        status      TEXT NOT NULL,
        source      TEXT NOT NULL UNIQUE,
        summary     TEXT NOT NULL,
        options     TEXT NOT NULL,
        allow_text  INTEGER NOT NULL,
        detail      TEXT NOT NULL,
        answer      TEXT,
        created_at  TEXT NOT NULL,
        resolved_at TEXT
      ) STRICT;
      CREATE INDEX attention_status ON attention (status, created_at);
      CREATE INDEX attention_turn ON attention (turn_id);
      CREATE INDEX attention_session ON attention (session_id, created_at);
    `,
  },
  {
    // Task 3.4 (R2.7): why the Core stopped a turn on its own (a loop guard), as JSON. NULL otherwise.
    version: 7,
    name: "turn_stop",
    sql: `ALTER TABLE turns ADD COLUMN stop TEXT;`,
  },
  {
    // Task 3.5 (R11, R1.7): a checkpoint per turn that edits files (a shadow-git tree hash),
    // what the user accepted since (the review base of a file, NULL content for "no file"), the
    // log of hunk decisions, and the rewind a session can still undo. Turns hidden by a rewind
    // point at it through `reverted_by`; once a new turn commits the rewind, they stay hidden.
    version: 8,
    name: "checkpoints",
    sql: `
      CREATE TABLE checkpoints (
        turn_id    TEXT PRIMARY KEY REFERENCES turns (id),
        session_id TEXT NOT NULL REFERENCES sessions (id),
        tree       TEXT NOT NULL,
        created_at TEXT NOT NULL
      ) STRICT;
      CREATE INDEX checkpoints_session ON checkpoints (session_id);
      CREATE TABLE review_bases (
        turn_id TEXT NOT NULL REFERENCES turns (id),
        path    TEXT NOT NULL,
        content BLOB,
        at      TEXT NOT NULL,
        PRIMARY KEY (turn_id, path)
      ) STRICT;
      CREATE TABLE hunk_decisions (
        turn_id  TEXT NOT NULL REFERENCES turns (id),
        hunk_id  TEXT NOT NULL,
        path     TEXT NOT NULL,
        decision TEXT NOT NULL CHECK (decision IN ('accepted', 'rejected')),
        at       TEXT NOT NULL,
        PRIMARY KEY (turn_id, hunk_id)
      ) STRICT;
      CREATE TABLE session_reverts (
        id          TEXT PRIMARY KEY,
        session_id  TEXT NOT NULL UNIQUE REFERENCES sessions (id),
        turn_id     TEXT NOT NULL REFERENCES turns (id),
        safety_tree TEXT NOT NULL,
        files       TEXT NOT NULL,
        created_at  TEXT NOT NULL
      ) STRICT;
      ALTER TABLE turns ADD COLUMN reverted_by TEXT;
    `,
  },
  {
    // Task 3.9: a subagent's session points at the session and `task` call that started it
    // (R9.2), and each session keeps the todo list its agent last wrote (JSON items).
    version: 9,
    name: "subagents_and_todos",
    sql: `
      ALTER TABLE sessions ADD COLUMN parent_session_id TEXT REFERENCES sessions (id);
      ALTER TABLE sessions ADD COLUMN parent_tool_call_id TEXT;
      CREATE UNIQUE INDEX sessions_parent_call ON sessions (parent_tool_call_id) WHERE parent_tool_call_id IS NOT NULL;
      CREATE TABLE session_todos (
        session_id TEXT PRIMARY KEY REFERENCES sessions (id),
        items      TEXT NOT NULL,
        updated_at TEXT NOT NULL
      ) STRICT;
    `,
  },
  {
    version: 10,
    name: "compaction_receipts",
    // A model view over the original append-only messages, never replacement history.
    sql: `
      CREATE TABLE compaction_heads (
        session_id TEXT PRIMARY KEY REFERENCES sessions (id),
        revision INTEGER NOT NULL,
        data TEXT NOT NULL
      ) STRICT;
      CREATE TABLE compaction_receipts (
        seq INTEGER PRIMARY KEY,
        session_id TEXT NOT NULL REFERENCES sessions (id),
        data TEXT NOT NULL
      ) STRICT;
      CREATE INDEX compaction_receipts_session ON compaction_receipts (session_id, seq);
    `,
  },
  {
    version: 11,
    name: "model_routing",
    sql: `
      CREATE TABLE routing_state (
        scope TEXT PRIMARY KEY,
        session_id TEXT NOT NULL REFERENCES sessions (id),
        data TEXT NOT NULL CHECK (json_valid(data))
      ) STRICT;
      CREATE INDEX routing_state_session ON routing_state (session_id);
      CREATE TABLE routing_decisions (
        seq INTEGER PRIMARY KEY,
        id TEXT NOT NULL UNIQUE,
        session_id TEXT NOT NULL REFERENCES sessions (id),
        turn_id TEXT NOT NULL REFERENCES turns (id),
        data TEXT NOT NULL CHECK (json_valid(data))
      ) STRICT;
      CREATE INDEX routing_decisions_turn ON routing_decisions (turn_id, seq);
      CREATE INDEX routing_decisions_session ON routing_decisions (session_id, seq);
    `,
  },
  {
    version: 12,
    name: "permission_reviews",
    // Receipts audit a review; only the running Core can hold permission authority.
    sql: `
      CREATE UNIQUE INDEX turns_review_owner ON turns (id, session_id);
      CREATE UNIQUE INDEX tool_calls_review_owner ON tool_calls (id, turn_id);
      CREATE TABLE permission_review_state (
        session_id TEXT PRIMARY KEY REFERENCES sessions (id) ON DELETE CASCADE,
        denials INTEGER NOT NULL CHECK (denials >= 0),
        disabled INTEGER NOT NULL CHECK (disabled IN (0, 1))
      ) STRICT;
      CREATE TABLE permission_review_receipts (
        tool_call_id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL REFERENCES sessions (id) ON DELETE CASCADE,
        turn_id TEXT NOT NULL,
        data TEXT NOT NULL CHECK (json_valid(data)),
        CHECK (json_extract(data, '$.sessionId') IS session_id),
        CHECK (json_extract(data, '$.turnId') IS turn_id),
        CHECK (json_extract(data, '$.toolCallId') IS tool_call_id),
        FOREIGN KEY (turn_id, session_id) REFERENCES turns (id, session_id) ON DELETE CASCADE,
        FOREIGN KEY (tool_call_id, turn_id) REFERENCES tool_calls (id, turn_id) ON DELETE CASCADE
      ) STRICT;
      CREATE INDEX permission_review_receipts_session ON permission_review_receipts (session_id);
    `,
  },
  {
    version: 13,
    name: "turn_role_defaults",
    sql: `ALTER TABLE turns ADD COLUMN role TEXT;`,
  },
  {
    version: 14,
    name: "session_artifacts",
    sql: `CREATE TABLE artifacts (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL REFERENCES sessions (id) ON DELETE CASCADE,
      turn_id TEXT,
      operation_key TEXT NOT NULL,
      fingerprint TEXT NOT NULL,
      bytes INTEGER NOT NULL CHECK (bytes >= 0 AND bytes <= 4194304),
      data TEXT NOT NULL CHECK (json_valid(data)),
      created_at TEXT NOT NULL,
      UNIQUE (session_id, operation_key),
      CHECK (json_extract(data, '$.artifact.id') IS id),
      CHECK (json_extract(data, '$.artifact.sessionId') IS session_id),
      CHECK (json_extract(data, '$.artifact.turnId') IS turn_id),
      FOREIGN KEY (turn_id,session_id) REFERENCES turns (id,session_id) ON DELETE CASCADE
    ) STRICT;
    CREATE INDEX artifacts_session ON artifacts (session_id,created_at,id);`,
  },
  {
    version: 15,
    name: "routing_scorecard",
    sql: `CREATE TABLE routing_observations (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      turn_id TEXT NOT NULL,
      model TEXT NOT NULL,
      task_class TEXT NOT NULL,
      data TEXT NOT NULL CHECK(json_valid(data)),
      FOREIGN KEY(turn_id,session_id) REFERENCES turns(id,session_id) ON DELETE CASCADE,
      CHECK(json_extract(data,'$.id') IS id),
      CHECK(json_extract(data,'$.sessionId') IS session_id),
      CHECK(json_extract(data,'$.turnId') IS turn_id),
      CHECK(json_extract(data,'$.model') IS model),
      CHECK(json_extract(data,'$.taskClass') IS task_class)
    ) STRICT;
    CREATE INDEX routing_observations_class ON routing_observations(task_class,model);
    CREATE TABLE routing_scorecard_feedback (
      event_id TEXT PRIMARY KEY,
      observation_id TEXT NOT NULL REFERENCES routing_observations(id) ON DELETE CASCADE,
      passed INTEGER NOT NULL CHECK(passed IN (0,1))
    ) STRICT;`,
  },
  {
    version: 16,
    name: "code_reviews",
    sql: `CREATE TABLE code_review_run (
      id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      revision INTEGER NOT NULL CHECK(revision>=0), state TEXT NOT NULL,
      operation_key TEXT UNIQUE, request_hash TEXT, created_at TEXT NOT NULL,
      data TEXT NOT NULL CHECK(json_valid(data)), source TEXT NOT NULL CHECK(json_valid(source)),
      CHECK(json_extract(data,'$.id') IS id), CHECK(json_extract(data,'$.sessionId') IS session_id),
      CHECK(json_extract(data,'$.revision') IS revision), CHECK(json_extract(data,'$.state') IS state)
    ) STRICT;
    CREATE INDEX code_review_session ON code_review_run(session_id,created_at DESC,id);
    CREATE TABLE code_review_settings (key TEXT PRIMARY KEY CHECK(key='workspace'), data TEXT NOT NULL CHECK(json_valid(data))) STRICT;`,
  },
  {
    version: 17,
    name: "research_sources",
    sql: `CREATE TABLE research_sources (
      session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      turn_id TEXT NOT NULL, url TEXT NOT NULL, kind TEXT NOT NULL CHECK(kind IN ('page','search')),
      title TEXT NOT NULL, fetched_at TEXT NOT NULL,
      PRIMARY KEY(turn_id,url,kind),
      FOREIGN KEY(turn_id,session_id) REFERENCES turns(id,session_id) ON DELETE CASCADE
    ) STRICT;
    CREATE INDEX research_sources_session ON research_sources(session_id,fetched_at,turn_id);`,
  },
  {
    version: 18,
    name: "durable_jobs",
    sql: `CREATE TABLE jobs (
      id TEXT PRIMARY KEY, kind TEXT NOT NULL, scope TEXT NOT NULL,
      turn_id TEXT UNIQUE REFERENCES turns(id) ON DELETE CASCADE,
      parent_job TEXT REFERENCES jobs(id) ON DELETE CASCADE,
      payload TEXT NOT NULL CHECK(json_valid(payload)),
      checkpoint TEXT NOT NULL DEFAULT '{}' CHECK(json_valid(checkpoint)),
      status TEXT NOT NULL CHECK(status IN ('queued','running','waiting','completed','failed','cancelled','blocked')),
      attempts INTEGER NOT NULL DEFAULT 0, fence INTEGER NOT NULL DEFAULT 0,
      lease_owner TEXT, lease_until INTEGER, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
    ) STRICT;
    CREATE INDEX jobs_dispatch ON jobs(status,lease_until,created_at);
    CREATE UNIQUE INDEX jobs_active_spec ON jobs(scope) WHERE kind='spec' AND status IN ('queued','running','waiting');
    CREATE TABLE job_delegations (
      call_id TEXT PRIMARY KEY REFERENCES tool_calls(id) ON DELETE CASCADE,
      parent_turn TEXT NOT NULL REFERENCES turns(id) ON DELETE CASCADE,
      child_turn TEXT NOT NULL UNIQUE REFERENCES turns(id) ON DELETE CASCADE,
      attempt TEXT NOT NULL UNIQUE,
      state TEXT NOT NULL CHECK(state IN ('pending','dispatched','returned','cancelled')),
      result TEXT CHECK(result IS NULL OR json_valid(result))
    ) STRICT;
    CREATE TABLE job_control (id INTEGER PRIMARY KEY CHECK(id=1), paused INTEGER NOT NULL CHECK(paused IN (0,1))) STRICT;
    INSERT INTO job_control VALUES (1,0);`,
  },
  {
    version: 19,
    name: "monitors",
    sql: `CREATE TABLE monitors (
      id TEXT PRIMARY KEY,
      record TEXT NOT NULL CHECK(json_valid(record))
    ) STRICT;`,
  },
];

export interface MigrationReport {
  readonly applied: readonly number[];
  readonly current: number;
  /** The copy taken before the pending migrations ran (`<db>.bak-<version>`), when one was. */
  readonly backup?: string;
}

/** How many `<db>.bak-<version>` copies are kept next to a database; older ones are removed. */
export const DEFAULT_BACKUPS_KEPT = 3;

export interface MigrateOptions {
  /**
   * Before a file database with pending migrations is migrated, it's copied to
   * `<db>.bak-<version>` (R52.2), and only the newest `keep` copies are kept. A new, empty
   * database (version 0) and an in-memory one have nothing to back up. `false` turns it off.
   */
  readonly backup?: { readonly keep?: number } | false;
}

/**
 * A database written by a newer Mermaide, at a schema version this build doesn't know. It's
 * refused, never migrated or opened for writing: this build can't tell what the newer tables mean.
 */
export class DatabaseTooNewError extends Error {
  override readonly name = "DatabaseTooNewError";
  readonly version: number;
  readonly supported: number;
  readonly path: string;
  constructor(input: { readonly version: number; readonly supported: number; readonly path: string }) {
    const where = input.path === "" ? "The database" : input.path;
    super(`${where} is at schema version ${input.version}, newer than this build of Mermaide supports (${input.supported}): a newer Mermaide wrote it. It's left unchanged. Update Mermaide, or move it aside to start over.`);
    this.version = input.version;
    this.supported = input.supported;
    this.path = input.path;
  }
}

const readVersionOf = (db: Db): number => {
  const row: unknown = db.prepare("SELECT COALESCE(MAX(version), 0) AS version FROM schema_migrations").get();
  return typeof row === "object" && row !== null && "version" in row && typeof row.version === "number" ? row.version : 0;
};

/** `<db>.bak-<version>`: the copy of a database at `version`, taken before it's migrated. */
export const databaseBackupPath = (file: string, version: number): string => `${file}.bak-${version}`;

/**
 * Copy the database to `<db>.bak-<version>` with `VACUUM INTO`: a consistent copy of everything
 * committed, the WAL included, taken while other connections keep reading. It's written to a
 * temporary name and renamed into place, private to the user like the database, so a crash never
 * leaves half a backup; a backup already at that name is replaced with this fresher one. Then
 * only the newest `keep` backups are kept.
 */
export function backupDatabase(db: Db, input: { readonly version: number; readonly keep?: number }): string {
  const file = db.name;
  const target = databaseBackupPath(file, input.version);
  const temp = `${target}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  if (process.platform === "win32") {
    ensureWindowsPrivateDirectory(path.dirname(file));
    verifyExistingWindowsPrivateFile(target);
    writeWindowsPrivateFile(temp, "");
  }
  try {
    db.prepare("VACUUM INTO ?").run(temp);
    if (process.platform === "win32") verifyWindowsPrivatePath(temp, false);
    else chmodSync(temp, 0o600);
    renameSync(temp, target);
    if (process.platform === "win32") verifyWindowsPrivatePath(target, false);
  } catch (error) {
    rmSync(temp, { force: true });
    throw error;
  }
  pruneDatabaseBackups(file, input.keep ?? DEFAULT_BACKUPS_KEPT);
  return target;
}

/** Remove all but the newest `keep` `<db>.bak-<version>` files next to `file`. */
export function pruneDatabaseBackups(file: string, keep: number): void {
  const dir = path.dirname(file);
  const prefix = `${path.basename(file)}.bak-`;
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return;
  }
  const backups = names
    .filter((name) => name.startsWith(prefix) && /^\d+$/.test(name.slice(prefix.length)))
    .map((name) => ({ name, version: Number(name.slice(prefix.length)) }))
    .sort((a, b) => b.version - a.version);
  for (const old of backups.slice(Math.max(0, keep))) {
    const backup = path.join(dir, old.name);
    if (process.platform === "win32") verifyExistingWindowsPrivateFile(backup);
    rmSync(backup, { force: true });
  }
}

/**
 * A first Windows Core startup otherwise flushes each database WAL once per
 * released migration. Install only a pristine schema in one FULL transaction.
 * better-sqlite3 nests the existing numbered steps as savepoints. A failed
 * install leaves the database empty, ready to retry. Never put a backup or
 * an upgrade inside this transaction, even if another writer won the race.
 */
export function initializeEmptyDatabase(db: Db, migrations: readonly Migration[] = coreMigrations): MigrationReport {
  const empty = () => db.prepare("SELECT 1 FROM main.sqlite_schema LIMIT 1").get() === undefined;
  if (!db.memory && !db.inTransaction && empty()) {
    const installed = db.transaction(() => empty() ? migrate(db, migrations) : undefined).immediate();
    if (installed) return installed;
  }
  return migrate(db, migrations);
}

/**
 * Apply pending migrations in order. Each migration runs in its own write transaction
 * together with its bookkeeping row, so a crash leaves the database at a known version.
 * Running it again applies nothing (idempotent).
 *
 * Safe when several processes open the same database at once (telemetry.db is shared by every
 * Core): each step re-reads the version inside a `BEGIN IMMEDIATE` transaction, so a migration
 * another process just applied is skipped instead of applied twice.
 *
 * Before anything is applied, a file database with pending migrations is backed up (R52.2; see
 * `MigrateOptions.backup`), and a database newer than `migrations` is refused with a
 * `DatabaseTooNewError` and left unchanged.
 */
export function migrate(db: Db, migrations: readonly Migration[] = coreMigrations, options: MigrateOptions = {}): MigrationReport {
  for (const [index, migration] of migrations.entries()) {
    if (migration.version !== index + 1) {
      throw new Error(`Migration versions must be 1, 2, 3, …; found ${migration.version} at position ${index + 1}`);
    }
  }
  db.exec(`CREATE TABLE IF NOT EXISTS schema_migrations (
    version    INTEGER PRIMARY KEY,
    name       TEXT NOT NULL,
    applied_at TEXT NOT NULL
  ) STRICT`);

  const tooNew = (version: number) => new DatabaseTooNewError({ version, supported: migrations.length, path: db.name === ":memory:" ? "" : db.name });
  const before = readVersionOf(db);
  if (before > migrations.length) throw tooNew(before);
  let backup: string | undefined;
  if (options.backup !== false && before > 0 && before < migrations.length && !db.memory && db.name !== "") {
    backup = backupDatabase(db, { version: before, ...(options.backup?.keep === undefined ? {} : { keep: options.backup.keep }) });
  }

  const record = db.prepare("INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)");
  const step = db.transaction((): number | undefined => {
    const current = readVersionOf(db);
    if (current > migrations.length) throw tooNew(current);
    const next = migrations[current];
    if (!next) return undefined;
    db.exec(next.sql);
    record.run(next.version, next.name, new Date().toISOString());
    return next.version;
  });
  const applied: number[] = [];
  for (let version = step.immediate(); version !== undefined; version = step.immediate()) applied.push(version);
  return { applied, current: migrations.length, ...(backup === undefined ? {} : { backup }) };
}
