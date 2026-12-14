import { createHash } from "node:crypto";
import { constants, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { databaseBackupPath, DatabaseTooNewError, migrate, openDatabase } from "@mermaide/storage";
import { afterEach, expect, it } from "vitest";
import { DecisionStore, openDecisionStore } from "../src/decisions.ts";
import { telemetryMigrations } from "../src/migrations.ts";

const cleanups: (() => void)[] = [];
afterEach(() => { for (const close of cleanups.splice(0).reverse()) close(); });
const at = Date.UTC(2026, 10, 3, 4);
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "mermaide-decisions-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "telemetry.db");
  const store = openDecisionStore(path, { workspaceHash: "workspace" });
  cleanups.push(() => store.close());
  return { store, path };
}
const digest = (text: string) => createHash("sha256").update(text).digest("hex");
function record(index: number) {
  const questions = { role: { type: "choice" as const, instructions: "Choose a role", criteria: { frontend: "UI", backend: "Core" } } };
  const state = JSON.stringify("Fixture task");
  return { id: "dec_" + index.toString(16).padStart(32, "0"), point: "task_role" as const, mode: "on" as const,
    workspaceHash: "workspace", sessionId: "ses_00000000000000000000000001", turnId: "trn_00000000000000000000000001", messageId: "message-" + index, atMs: at + index,
    backend: "builtin", model: "fake/model", state, stateHash: digest(state), schemaHash: digest(JSON.stringify(["task_role", questions])), questions,
    prediction: { role: { type: "choice" as const, value: "frontend", probabilities: { frontend: 0.9, backend: 0.1 }, confidence: 0.8 } },
    effective: { role: "frontend" }, fallback: { role: "backend" }, provenance: { role: { source: "stated" as const, calibration: "uncalibrated" as const } },
    reason: null, acted: true, latencyMs: 100, cached: false,
  };
}

it("persists explicit point settings with revisions and keeps other workspaces off", () => {
  const { store, path } = fixture();
  expect(store.settings().every(setting => setting.mode === "off" && setting.revision === 0)).toBe(true);
  const updated = store.configure({ point: "task_role", mode: "shadow", timeoutMs: 2000, expectedRevision: 0 });
  expect(updated).toMatchObject({ point: "task_role", mode: "shadow", timeoutMs: 2000, revision: 1 });
  expect(() => store.configure({ point: "task_role", mode: "on", expectedRevision: 0 })).toThrow(/revision/i);
  expect(() => store.configure({ point: "compaction_keep", mode: "on", expectedRevision: 0 })).toThrow(/shadow/i);
  const other = openDecisionStore(path, { workspaceHash: "other-workspace" }); cleanups.push(() => other.close());
  expect(other.settings().every(setting => setting.mode === "off")).toBe(true);
});

it("paginates stable durable records and isolates workspace ownership", () => {
  const { store, path } = fixture();
  for (const i of [1, 2, 3]) store.append(record(i));
  const first = store.list({ limit: 2 });
  expect(first.records.map(item => item.id)).toEqual([record(3).id, record(2).id]);
  expect(first.nextCursor).toEqual(expect.any(String));
  expect(store.list({ limit: 2, cursor: first.nextCursor! }).records.map(item => item.id)).toEqual([record(1).id]);
  expect(() => store.list({ cursor: "invalid" })).toThrow(/cursor/i);
  const other = openDecisionStore(path, { workspaceHash: "other-workspace" }); cleanups.push(() => other.close());
  expect(other.get(record(1).id)).toBeNull();
  expect(other.list({}).records).toEqual([]);
  expect(() => other.append(record(4))).toThrow(/workspace/i);
});

it("binds feedback to the stored message, question, source and revision", () => {
  const { store, path } = fixture(), row = record(1);
  store.append(row);
  const input = { id: row.id, sessionId: row.sessionId, messageId: row.messageId, questionId: "role", verdict: false, expectedRevision: 0 };
  const feedback = store.feedback(input);
  expect(feedback).toMatchObject({ verdict: false, correctLabel: null, revision: 1, source: "user" });
  expect(() => store.feedback(input)).toThrow(/revision/i);
  expect(() => store.feedback({ ...input, expectedRevision: 1, messageId: "wrong-message" })).toThrow(/message/i);
  expect(() => store.feedback({ ...input, expectedRevision: 1, correctLabel: "not-an-option" })).toThrow(/label/i);
  expect(store.feedback({ ...input, expectedRevision: 1, correctLabel: "backend" })).toMatchObject({ correctLabel: "backend", revision: 2 });
  const other = openDecisionStore(path, { workspaceHash: "other-workspace" }); cleanups.push(() => other.close());
  expect(() => other.feedback({ ...input, expectedRevision: 2 })).toThrow(/not found/i);
  expect(store.get(row.id)?.feedback).toHaveLength(1);
});

it("reports labeled accuracy and fallback agreement with separate honest denominators", () => {
  const { store } = fixture(), one = record(1), two = record(2), three = record(3);
  store.append(one);
  store.append({ ...two, prediction: { role: { type: "choice", value: "backend", probabilities: { frontend: 0.1, backend: 0.9 }, confidence: 0.8 } }, effective: { role: "backend" } });
  store.append({ ...three, prediction: null, provenance: {}, effective: three.fallback, reason: "timeout", acted: false });
  store.feedback({ id: one.id, sessionId: one.sessionId, messageId: one.messageId, questionId: "role", verdict: true, expectedRevision: 0 });
  const metric = store.metrics().points.find(item => item.point === "task_role");
  expect(metric).toMatchObject({ decisions: 3, predictedQuestions: 2, labeled: 1, correct: 1, accuracy: 1, agreed: 1, agreement: 0.5, failed: 1 });
  expect(metric?.confidenceHistogram.reduce((sum, bin) => sum + bin.count, 0)).toBe(2);
});

it("backs up version 3 and preserves budget data while adding decision records", () => {
  const dir = mkdtempSync(join(tmpdir(), "mermaide-decision-migration-")); cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "telemetry.db"), db = openDatabase(path);
  migrate(db, telemetryMigrations.filter(migration => migration.version <= 3));
  db.prepare("INSERT INTO budget_limit VALUES ('limit','day',NULL,NULL,'UTC',1000000000,1,1)").run();
  db.close();
  const store = openDecisionStore(path, { workspaceHash: "workspace" }); cleanups.push(() => store.close());
  store.append(record(1));
  expect(existsSync(path + ".bak-3")).toBe(true);
  const backup = openDatabase(path + ".bak-3"); cleanups.push(() => backup.close());
  expect(backup.prepare("SELECT limit_units FROM budget_limit WHERE id='limit'").pluck().get()).toBe(1_000_000_000);
  expect(backup.prepare("SELECT name FROM sqlite_master WHERE name='decision'").get()).toBeUndefined();
  expect(store.get(record(1).id)?.id).toBe(record(1).id);
});

it("rejects altered state/schema identities and duplicate records without replacing evidence", () => {
  const { store } = fixture(), row = record(1);
  expect(() => store.append({ ...row, stateHash: "0".repeat(64) })).toThrow(/state/i);
  expect(() => store.append({ ...row, schemaHash: "0".repeat(64) })).toThrow(/schema/i);
  store.append(row);
  expect(() => store.append({ ...row, acted: false })).toThrow();
  expect(store.get(row.id)?.acted).toBe(true);
});

it("projects append-only application rejections without changing prediction evidence or labels", () => {
  const { store, path } = fixture(), row = { ...record(1), questionReasons: { role: null } }; store.append(row);
  store.rejectApplication(row.id, "cancelled"); store.rejectApplication(row.id, "cancelled");
  expect(store.get(row.id)).toMatchObject({ acted: false, reason: "cancelled", effective: row.fallback, prediction: row.prediction, questionReasons: { role: "cancelled" }, feedback: [] });
  expect(store.list({}).records[0]).toMatchObject({ acted: false, reason: "cancelled", effective: row.fallback });
  expect(store.metrics().points.find(point => point.point === "task_role")).toMatchObject({ decisions: 1, predictedQuestions: 1, failed: 1, labeled: 0 });
  const db = openDatabase(path); cleanups.push(() => db.close());
  const original = db.prepare("SELECT record_json FROM decision WHERE id=?").pluck().get(row.id) as string;
  expect(JSON.parse(original)).toMatchObject({ acted: true, effective: { role: "frontend" } });
  expect(db.prepare("SELECT COUNT(*) FROM decision_application_rejection").pluck().get()).toBe(1);
  const other = openDecisionStore(path, { workspaceHash: "other-workspace" }); cleanups.push(() => other.close());
  expect(() => other.rejectApplication(row.id, "cancelled")).toThrow(/not found/i);
});

it("backs up version 5 without changing existing decisions when adding rejection receipts", () => {
  const dir = mkdtempSync(join(tmpdir(), "mermaide-decision-rejection-migration-")); cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "telemetry.db"), db = openDatabase(path);
  migrate(db, telemetryMigrations.filter(migration => migration.version <= 5));
  new DecisionStore(db, "workspace", () => at).append(record(1)); db.close();
  const store = openDecisionStore(path, { workspaceHash: "workspace" }); cleanups.push(() => store.close());
  expect(existsSync(path + ".bak-5")).toBe(true);
  const backup = openDatabase(path + ".bak-5"); cleanups.push(() => backup.close());
  expect(backup.prepare("SELECT name FROM sqlite_master WHERE name='decision_application_rejection'").get()).toBeUndefined();
  expect(store.get(record(1).id)?.acted).toBe(true);
  const evidence = backup.prepare("SELECT record_json FROM decision WHERE id=?").pluck().get(record(1).id) as string;
  expect(JSON.parse(evidence)).toMatchObject({ acted: true, effective: { role: "frontend" } });
  store.rejectApplication(record(1).id, "cancelled");
  expect(store.get(record(1).id)?.acted).toBe(false);
  const current = openDatabase(path); cleanups.push(() => current.close());
  expect(() => migrate(current, telemetryMigrations.filter(migration => migration.version <= 5))).toThrow(/newer|version/i);
  expect(current.prepare("SELECT COUNT(*) FROM decision_application_rejection").pluck().get()).toBe(1);
});

it("restores only the named telemetry v5 backup and keeps the v6 archive readable", () => {
  const dir = mkdtempSync(join(tmpdir(), "mermaide-telemetry-rollback-")); cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "telemetry.db"), original = record(1), later = record(2);
  const history = join(dir, "workspace.db"), historyDb = openDatabase(history);
  try {
    migrate(historyDb);
    historyDb.prepare("INSERT INTO sessions (id,title,type,mode,status,created_at,updated_at) VALUES (?, 'History fixture', 'vibe', 'autopilot', 'idle', ?, ?)").run(original.sessionId, "2026-11-18", "2026-11-18");
  } finally { historyDb.close(); }
  const historyBytes = readFileSync(history);
  const v5 = telemetryMigrations.filter(migration => migration.version <= 5);
  const baseline = openDatabase(path);
  try {
    migrate(baseline, v5);
    new DecisionStore(baseline, "workspace", () => at).append(original);
    baseline.prepare("INSERT INTO budget_limit VALUES ('limit','day',NULL,NULL,'UTC',1000000000,1,1)").run();
  } finally { baseline.close(); }
  const upgraded = openDecisionStore(path, { workspaceHash: "workspace" });
  try {
    upgraded.append(later);
    upgraded.rejectApplication(original.id, "cancelled");
    expect(upgraded.get(original.id)?.acted).toBe(false);
  } finally { upgraded.close(); }
  const current = openDatabase(path);
  try { expect(() => migrate(current, v5)).toThrow(DatabaseTooNewError); }
  finally { current.close(); }

  // Every connection is closed. Preserve the latest data before the one-file replacement.
  expect(existsSync(path + "-wal")).toBe(false);
  expect(existsSync(path + "-shm")).toBe(false);
  const archiveDir = join(dir, "archive-v6"); mkdirSync(archiveDir, { mode: 0o700 });
  const archive = join(archiveDir, "telemetry.db"), backup = databaseBackupPath(path, 5), staged = path + ".restore";
  copyFileSync(path, archive, constants.COPYFILE_EXCL);
  copyFileSync(backup, staged, constants.COPYFILE_EXCL);
  renameSync(staged, path);

  for (const attempt of [1, 2]) {
    const restored = openDatabase(path);
    try {
      expect(migrate(restored, v5), `v5 open ${attempt}`).toEqual({ applied: [], current: 5 });
      expect(restored.prepare("SELECT id FROM decision").pluck().all()).toEqual([original.id]);
      const row = restored.prepare("SELECT record_json FROM decision WHERE id=?").pluck().get(original.id) as string;
      expect(JSON.parse(row)).toMatchObject({ acted: true, prediction: original.prediction });
      expect(restored.prepare("SELECT limit_units FROM budget_limit WHERE id='limit'").pluck().get()).toBe(1_000_000_000);
    } finally { restored.close(); }
  }
  expect(readFileSync(history)).toEqual(historyBytes);
  const retained = openDecisionStore(archive, { workspaceHash: "workspace" });
  try {
    expect(retained.get(original.id)).toMatchObject({ acted: false, reason: "cancelled", prediction: original.prediction });
    expect(retained.get(later.id)?.id).toBe(later.id);
  } finally { retained.close(); }
});
