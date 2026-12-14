import { afterEach, expect, it } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync, realpathSync } from "node:fs";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { gzipSync, gunzipSync } from "node:zlib";
import Database from "better-sqlite3";
import { exportData, inspectArchive, verifyArchive } from "../src/lifecycle/archive.ts";

const dirs: string[] = [];
afterEach(() => { dirs.splice(0).forEach(dir => rmSync(dir, { recursive: true, force: true })); });
function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "mermaide-data-archive-"))); dirs.push(root);
  const configDir = join(root, "config"), dataDir = join(configDir, "data"); mkdirSync(dataDir, { recursive: true });
  const write = (path: string, contents: string) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, contents); };
  return { root, configDir, dataDir, write };
}

it("streams config and managed data with verified hashes while omitting runtime credentials and locks", async () => {
  const roots = fixture();
  roots.write(join(roots.configDir, "models.yaml"), "version: 1\nroles: {}\n");
  roots.write(join(roots.dataDir, "memory", "entries.json"), '{"version":1,"entries":["User note"]}');
  roots.write(join(roots.dataDir, "run", "core.json"), '{"token":"runtime-token-canary"}');
  roots.write(join(roots.dataDir, "config-safety", "trust.json"), "Prior approval must not transfer.");
  const archive = join(roots.root, "saved.mermaide-backup");
  const receipt = await exportData(roots, archive);
  expect(receipt.files).toBe(2);
  const manifest = await inspectArchive(archive);
  expect(manifest.version).toBe(1);
  expect(manifest.files.map(file => `${file.root}/${file.path}`).sort()).toEqual(["config/models.yaml", "data/memory/entries.json"]);
  expect(manifest.omissions.some(item => item.path === "run/core.json")).toBe(true);
  expect(gunzipSync(readFileSync(archive)).toString("utf8")).not.toContain("runtime-token-canary");
  const stage = join(roots.root, "stage");
  expect(await verifyArchive(archive, { stageDir: stage })).toEqual(manifest);
  expect(readFileSync(join(stage, "config", "models.yaml"), "utf8")).toBe("version: 1\nroles: {}\n");
  expect(readFileSync(join(stage, "data", "memory", "entries.json"), "utf8")).toContain("User note");
});

it("captures a consistent SQLite image including committed WAL rows without migrating the source", async () => {
  const roots = fixture(), path = join(roots.dataDir, "telemetry.db");
  const db = new Database(path); db.pragma("journal_mode=WAL"); db.pragma("user_version=4");
  db.exec("CREATE TABLE schema_migrations(version INTEGER PRIMARY KEY,name TEXT,applied_at TEXT); INSERT INTO schema_migrations VALUES (4,'fixture','2026-11-03'); CREATE TABLE fixture(value TEXT); INSERT INTO fixture VALUES ('committed WAL value')");
  try {
    const archive = join(roots.root, "database.mermaide-backup"); await exportData(roots, archive);
    const stage = join(roots.root, "stage"), manifest = await verifyArchive(archive, { stageDir: stage });
    expect(manifest.databases).toContainEqual({ root: "data", path: "telemetry.db", version: 4 });
    expect(manifest.files.some(file => file.path.endsWith("-wal") || file.path.endsWith("-shm"))).toBe(false);
    const copy = new Database(join(stage, "data", "telemetry.db"), { readonly: true });
    try { expect(copy.prepare("SELECT value FROM fixture").get()).toEqual({ value: "committed WAL value" }); } finally { copy.close(); }
    expect(db.pragma("user_version", { simple: true })).toBe(4);
  } finally { db.close(); }
});

it("keeps unknown WAL-named user files and refuses an oversized export without publishing it", async () => {
  const roots = fixture(); roots.write(join(roots.dataDir, "memory", "notes.db-wal"), "opaque user content");
  const archive = join(roots.root, "opaque.mermaide-backup");
  expect((await exportData(roots, archive)).files).toBe(1);
  expect((await inspectArchive(archive)).files.map(file => file.path)).toEqual(["memory/notes.db-wal"]);
  const limited = join(roots.root, "limited.mermaide-backup");
  await expect(exportData(roots, limited, { maxBytes: 1 })).rejects.toThrow(/size|limit/i);
  expect(existsSync(limited)).toBe(false);
});

it("streams multiple binary chunks and never overwrites a previously published archive", async () => {
  const roots = fixture(), content = Buffer.alloc(2 * 1024 * 1024);
  for (let index=0; index<content.length; index++) content[index]=index%251;
  mkdirSync(join(roots.dataDir, "memory")); writeFileSync(join(roots.dataDir, "memory", "binary"), content);
  const archive = join(roots.root, "binary.mermaide-backup"); await exportData(roots, archive);
  const original = readFileSync(archive), stage = join(roots.root, "stage");
  await verifyArchive(archive, { stageDir: stage });
  expect(readFileSync(join(stage, "data", "memory", "binary")).equals(content)).toBe(true);
  await expect(exportData(roots, archive)).rejects.toThrow();
  expect(readFileSync(archive).equals(original)).toBe(true);
});

it("requires schema metadata only for managed database images and releases maintenance after output errors", async () => {
  const roots = fixture(), db = new Database(join(roots.dataDir, "telemetry.db"));
  db.exec("CREATE TABLE schema_migrations(version INTEGER PRIMARY KEY,name TEXT,applied_at TEXT); INSERT INTO schema_migrations VALUES (4,\'fixture\',\'2026-11-03\')"); db.close();
  const archive = join(roots.root, "database.mermaide-backup"); await exportData(roots, archive);
  const records = gunzipSync(readFileSync(archive)).toString("utf8").trimEnd().split("\n").map(line => JSON.parse(line));
  for (const record of records) if (record.type === "file") delete record.databaseVersion;
  const bad = join(roots.root, "missing-version.mermaide-backup"); writeFileSync(bad, gzipSync(records.map(record => JSON.stringify(record)).join("\n") + "\n"));
  await expect(inspectArchive(bad)).rejects.toThrow(/schema.*metadata/i);
  await expect(exportData(roots, join(roots.root, "missing-parent", "backup"))).rejects.toThrow();
  expect((await exportData(roots, join(roots.root, "retry.mermaide-backup"))).files).toBe(1);
});

it("rejects tampering, truncation, oversized records, traversal, and duplicate paths before installation", async () => {
  const roots = fixture(); roots.write(join(roots.configDir, "models.yaml"), "version: 1\n");
  const archive = join(roots.root, "original.mermaide-backup"); await exportData(roots, archive);
  const lines = gunzipSync(readFileSync(archive)).toString("utf8").trimEnd().split("\n");
  const corrupt = join(roots.root, "corrupt.mermaide-backup"), stage = join(roots.root, "stage");
  const changed = lines.map(line => { const record = JSON.parse(line); if (record.type === "chunk") record.data = Buffer.from("tampered").toString("base64"); return JSON.stringify(record); });
  writeFileSync(corrupt, gzipSync(changed.join("\n") + "\n"));
  await expect(verifyArchive(corrupt, { stageDir: stage })).rejects.toThrow(/hash|size/i);
  expect(existsSync(stage)).toBe(false);
  writeFileSync(corrupt, gzipSync(lines.slice(0, -1).join("\n") + "\n"));
  await expect(inspectArchive(corrupt)).rejects.toThrow(/complete|manifest|terminat/i);
  await expect(inspectArchive(archive, { maxBytes: 1 })).rejects.toThrow(/limit|size/i);
  const traversal = lines.map(line => { const record=JSON.parse(line); if(record.type === "file") record.path="../escape"; return JSON.stringify(record); });
  writeFileSync(corrupt, gzipSync(traversal.join("\n") + "\n"));
  await expect(verifyArchive(corrupt, { stageDir: stage })).rejects.toThrow(/path/i);
  expect(existsSync(join(roots.root, "escape"))).toBe(false);
  const end = lines.findIndex(line => JSON.parse(line).type === "end-file");
  writeFileSync(corrupt, gzipSync([...lines.slice(0, end + 1), ...lines.slice(1, end + 1), ...lines.slice(end + 1)].join("\n") + "\n"));
  await expect(inspectArchive(corrupt)).rejects.toThrow(/duplicate/i);
});
