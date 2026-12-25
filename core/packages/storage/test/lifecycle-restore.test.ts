import { afterEach, expect, it } from "vitest";
import { chmodSync, lstatSync, mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync, realpathSync, symlinkSync, readdirSync, appendFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { gzipSync, gunzipSync } from "node:zlib";
import Database from "better-sqlite3";
import { exportData, inspectArchive, manifestDigest } from "../src/lifecycle/archive.ts";
import { claimWorkspace } from "../../cli/src/runfile.ts";
import { importData, recoverDataRestore, restoreDataBackup } from "../src/lifecycle/restore.ts";
import { verifyWindowsPrivatePath } from "../src/windows-privacy.ts";

const dirs: string[] = [];
afterEach(() => { dirs.splice(0).forEach(dir => rmSync(dir, { recursive: true, force: true })); });
function fixture(label: string) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), `mermaide-${label}-`))); dirs.push(root);
  const configDir = join(root, "config"), dataDir = join(configDir, "data"); mkdirSync(dataDir, { recursive: true });
  const write = (path: string, content: string) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, content); };
  write(join(configDir, "models.yaml"), `version: 1\nfixture: ${label}\n`);
  write(join(dataDir, "memory", "notes.json"), JSON.stringify({ version: 1, note: label }));
  return { root, configDir, dataDir, write };
}

it.skipIf(process.platform !== "win32")("atomically replaces a read-only private restore target and restores its original bytes and read-only attribute on undo", async () => {
  const source = fixture("source"), target = fixture("target"), archive = join(source.root, "readonly.mermaide-backup");
  const file = join(target.dataDir, "memory", "notes.json"), original = readFileSync(file);
  chmodSync(file, 0o400);
  try {
    const receipt = await exportData(source, archive);
    const imported = await importData(target, archive, { approvalHash: receipt.manifestSha256, overwrite: true });
    expect(JSON.parse(readFileSync(file, "utf8")).note).toBe("source");
    expect(() => verifyWindowsPrivatePath(file, false)).not.toThrow();
    expect(await restoreDataBackup(target, imported.recoveryId)).toMatchObject({ recovered: true });
    expect(readFileSync(file)).toEqual(original);
    expect(lstatSync(file).mode & 0o200).toBe(0);
    expect(() => verifyWindowsPrivatePath(file, false)).not.toThrow();
  } finally { if (existsSync(file)) chmodSync(file, 0o600); }
});

it("requires the reviewed manifest and explicit overwrite, then restores the exact prior data on undo", async () => {
  const source = fixture("source"), target = fixture("target"), archive = join(source.root, "saved.mermaide-backup");
  const receipt = await exportData(source, archive);
  target.write(join(target.configDir, "unrelated.txt"), "Keep this unrelated file.");
  const before = readFileSync(join(target.configDir, "models.yaml"), "utf8");
  await expect(importData(target, archive, { approvalHash: "0".repeat(64), overwrite: true })).rejects.toThrow(/review|hash/i);
  await expect(importData(target, archive, { approvalHash: receipt.manifestSha256, overwrite: false })).rejects.toThrow(/overwrite|exist/i);
  expect(readFileSync(join(target.configDir, "models.yaml"), "utf8")).toBe(before);
  const restored = await importData(target, archive, { approvalHash: receipt.manifestSha256, overwrite: true });
  expect(readFileSync(join(target.configDir, "models.yaml"), "utf8")).toContain("source");
  expect(JSON.parse(readFileSync(join(target.dataDir, "memory", "notes.json"), "utf8")).note).toBe("source");
  expect(readFileSync(join(target.configDir, "unrelated.txt"), "utf8")).toBe("Keep this unrelated file.");
  expect(await restoreDataBackup(target, restored.recoveryId)).toMatchObject({ recovered: true });
  expect(readFileSync(join(target.configDir, "models.yaml"), "utf8")).toBe(before);
  expect(JSON.parse(readFileSync(join(target.dataDir, "memory", "notes.json"), "utf8")).note).toBe("target");
  expect(await restoreDataBackup(target, restored.recoveryId)).toMatchObject({ recovered: false });
});

it("rolls back a cancelled import after one file and removes newly installed files", async () => {
  const source = fixture("source"), target = fixture("target"); source.write(join(source.dataDir, "new-entry"), "new source data");
  const archive = join(source.root, "saved.mermaide-backup"), receipt = await exportData(source, archive), controller = new AbortController();
  await expect(importData(target, archive, { approvalHash: receipt.manifestSha256, overwrite: true, signal: controller.signal, onProgress: progress => { if (progress.phase === "installing" && progress.files === 1) controller.abort(); } })).rejects.toThrow(/cancel|abort/i);
  expect(readFileSync(join(target.configDir, "models.yaml"), "utf8")).toContain("target");
  expect(JSON.parse(readFileSync(join(target.dataDir, "memory", "notes.json"), "utf8")).note).toBe("target");
  expect(existsSync(join(target.dataDir, "new-entry"))).toBe(false);
  expect(await recoverDataRestore(target)).toMatchObject({ recovered: false });
});

it("recovers an actual process death between replacements and makes repeated recovery a no-op", async () => {
  const source = fixture("source"), target = fixture("target"), archive = join(source.root, "saved.mermaide-backup"), receipt = await exportData(source, archive);
  const child = spawnSync(process.execPath, [fileURLToPath(new URL("./support/restore-worker.mjs", import.meta.url)), target.dataDir, target.configDir, archive, receipt.manifestSha256], { encoding: "utf8", timeout: 10000 });
  expect(child.status, child.stderr).toBe(19);
  expect(await recoverDataRestore(target)).toMatchObject({ recovered: true });
  expect(readFileSync(join(target.configDir, "models.yaml"), "utf8")).toContain("target");
  expect(JSON.parse(readFileSync(join(target.dataDir, "memory", "notes.json"), "utf8")).note).toBe("target");
  expect(await recoverDataRestore(target)).toMatchObject({ recovered: false });
}, 15000);

it("omits local recovery history from later exports and refuses undo over newer user edits", async () => {
  const source = fixture("source"), target = fixture("target"), archive = join(source.root, "saved.mermaide-backup"), receipt = await exportData(source, archive);
  const restored = await importData(target, archive, { approvalHash: receipt.manifestSha256, overwrite: true });
  const next = join(target.root, "next.mermaide-backup"); await exportData(target, next);
  const manifest = await inspectArchive(next);
  expect(manifest.files.some(file => file.path.startsWith("lifecycle/restore/"))).toBe(false);
  expect(manifest.omissions.some(file => file.path.startsWith("lifecycle/restore/"))).toBe(true);
  target.write(join(target.configDir, "models.yaml"), "New user change");
  await expect(restoreDataBackup(target, restored.recoveryId)).rejects.toThrow(/conflict|newer/i);
  expect(readFileSync(join(target.configDir, "models.yaml"), "utf8")).toBe("New user change");
  expect(await recoverDataRestore(target)).toMatchObject({ recovered: false });
});

it("validates every recovery copy before undo changes any installed file", async () => {
  const source = fixture("source"), target = fixture("target"), archive = join(source.root, "saved.mermaide-backup"), receipt = await exportData(source, archive);
  const restored = await importData(target, archive, { approvalHash: receipt.manifestSha256, overwrite: true });
  writeFileSync(join(target.dataDir, "lifecycle", "restore", restored.recoveryId, "before", "0"), "Corrupt recovery copy");
  await expect(restoreDataBackup(target, restored.recoveryId)).rejects.toThrow(/hash/i);
  expect(readFileSync(join(target.configDir, "models.yaml"), "utf8")).toContain("source");
  expect(JSON.parse(readFileSync(join(target.dataDir, "memory", "notes.json"), "utf8")).note).toBe("source");
  expect(await recoverDataRestore(target)).toMatchObject({ recovered: false });
});

it("blocks export and Core startup after a crash, and recovers despite an incomplete last journal record", async () => {
  const source = fixture("source"), target = fixture("target"), archive = join(source.root, "saved.mermaide-backup"), receipt = await exportData(source, archive);
  const child = spawnSync(process.execPath, [fileURLToPath(new URL("./support/restore-worker.mjs", import.meta.url)), target.dataDir, target.configDir, archive, receipt.manifestSha256], { encoding: "utf8", timeout: 10000 });
  expect(child.status, child.stderr).toBe(19);
  await expect(exportData(target, join(target.root, "partial.mermaide-backup"))).rejects.toThrow(/recover|restore/i);
  const workspace = join(target.root, "workspace"); mkdirSync(workspace);
  const claimed = claimWorkspace({ dataDir: target.dataDir, workspace }); if (claimed.ok) claimed.claim.lock.release();
  expect(claimed.ok).toBe(false); if (!claimed.ok) expect(claimed.error.message).toMatch(/recover|restore/i);
  const recoveryRoot = join(target.dataDir, "lifecycle", "restore"), id = readdirSync(recoveryRoot)[0]!;
  appendFileSync(join(recoveryRoot, id, "journal.ndjson"), "{\"type\":\"installed\"");
  expect(await recoverDataRestore(target)).toMatchObject({ recovered: true });
  expect(JSON.parse(readFileSync(join(target.dataDir, "memory", "notes.json"), "utf8")).note).toBe("target");
  const resumed = claimWorkspace({ dataDir: target.dataDir, workspace }); expect(resumed.ok).toBe(true); if (resumed.ok) resumed.claim.lock.release();
}, 15000);

it.skipIf(process.platform !== "darwin")("uses canonical data-root identity across the macOS var alias", async () => {
  const source = fixture("source"), target = fixture("target"), archive = join(source.root, "saved.mermaide-backup"), receipt = await exportData(source, archive);
  const alias = { dataDir: target.dataDir.replace(/^\/private\/var\//, "/var/"), configDir: target.configDir.replace(/^\/private\/var\//, "/var/") };
  expect(alias.dataDir).not.toBe(target.dataDir);
  const restored = await importData(alias, archive, { approvalHash: receipt.manifestSha256, overwrite: true });
  expect(await restoreDataBackup(target, restored.recoveryId)).toMatchObject({ recovered: true });
  expect(JSON.parse(readFileSync(join(target.dataDir, "memory", "notes.json"), "utf8")).note).toBe("target");
});

it("does not block startup because a completed recovery copy was later damaged", async () => {
  const source = fixture("source"), target = fixture("target"), archive = join(source.root, "saved.mermaide-backup"), receipt = await exportData(source, archive);
  const restored = await importData(target, archive, { approvalHash: receipt.manifestSha256, overwrite: true });
  writeFileSync(join(target.dataDir, "lifecycle", "restore", restored.recoveryId, "journal.ndjson"), "Damaged historical recovery metadata");
  const workspace = join(target.root, "workspace"); mkdirSync(workspace);
  const claimed = claimWorkspace({ dataDir: target.dataDir, workspace }); if (claimed.ok) claimed.claim.lock.release();
  expect(claimed.ok).toBe(true);
  await expect(restoreDataBackup(target, restored.recoveryId)).rejects.toThrow(/journal|header|JSON/i);
  expect(JSON.parse(readFileSync(join(target.dataDir, "memory", "notes.json"), "utf8")).note).toBe("source");
});

it("recovers an empty interrupted journal header without changing user data", async () => {
  const target = fixture("target"), id = "a".repeat(32), path = join(target.dataDir, "lifecycle", "restore", id);
  mkdirSync(path, { recursive: true }); writeFileSync(join(path, "journal.ndjson"), "{\"type\":\"sta");
  expect(await recoverDataRestore(target)).toMatchObject({ recovered: false });
  expect(JSON.parse(readFileSync(join(target.dataDir, "memory", "notes.json"), "utf8")).note).toBe("target");
  const workspace = join(target.root, "workspace"); mkdirSync(workspace);
  const claimed = claimWorkspace({ dataDir: target.dataDir, workspace }); expect(claimed.ok).toBe(true); if (claimed.ok) claimed.claim.lock.release();
});

it("rejects a self-consistent forged schema declaration before invoking migrations or replacing data", async () => {
  const source = fixture("source"), target = fixture("target"), db = new Database(join(source.dataDir, "telemetry.db"));
  db.exec("CREATE TABLE schema_migrations(version INTEGER PRIMARY KEY,name TEXT,applied_at TEXT); INSERT INTO schema_migrations VALUES (4,\'fixture\',\'2026-11-03\')"); db.close();
  const archive = join(source.root, "original.mermaide-backup"); await exportData(source, archive);
  const manifest = await inspectArchive(archive); manifest.databases[0]!.version = 0;
  const approvalHash = manifestDigest(manifest), records = gunzipSync(readFileSync(archive)).toString("utf8").trimEnd().split("\n").map(line => JSON.parse(line));
  for (const record of records) { if (record.type === "file" && record.path === "telemetry.db") record.databaseVersion = 0; if (record.type === "complete") record.manifestSha256 = approvalHash; }
  const forged = join(source.root, "forged.mermaide-backup"); writeFileSync(forged, gzipSync(records.map(record => JSON.stringify(record)).join("\n") + "\n"));
  await expect(importData(target, forged, { approvalHash, overwrite: true, migrateDatabase: () => { throw new Error("The migration adapter must not run"); } })).rejects.toThrow(/version.*manifest/i);
  expect(readFileSync(join(target.configDir, "models.yaml"), "utf8")).toContain("target");
  expect(existsSync(join(target.dataDir, "telemetry.db"))).toBe(false);
});

it("refuses destination links before touching outside data and invalidates prior approval state", async () => {
  const source = fixture("source"), target = fixture("target"), outside = fixture("outside");
  const archive = join(source.root, "saved.mermaide-backup"), receipt = await exportData(source, archive);
  rmSync(join(target.dataDir, "memory"), { recursive: true }); symlinkSync(join(outside.dataDir, "memory"), join(target.dataDir, "memory"), "dir");
  await expect(importData(target, archive, { approvalHash: receipt.manifestSha256, overwrite: true })).rejects.toThrow(/link/i);
  expect(JSON.parse(readFileSync(join(outside.dataDir, "memory", "notes.json"), "utf8")).note).toBe("outside");
  rmSync(join(target.dataDir, "memory")); mkdirSync(join(target.dataDir, "memory"));
  target.write(join(target.dataDir, "config-safety", "prior-trust.json"), "Prior native approval");
  await importData(target, archive, { approvalHash: receipt.manifestSha256, overwrite: true });
  expect(existsSync(join(target.dataDir, "config-safety", "prior-trust.json"))).toBe(false);
});
