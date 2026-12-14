import { afterEach, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";

const dirs: string[] = [];
afterEach(() => { dirs.splice(0).forEach(dir => rmSync(dir, { recursive: true, force: true })); });
function fixture(label: string) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "mermaide-data-command-"))); dirs.push(root);
  const configDir = join(root, "config"), dataDir = join(configDir, "data"), home = join(root, "home"); mkdirSync(join(dataDir, "memory"), { recursive: true }); mkdirSync(home);
  writeFileSync(join(configDir, "preferences.json"), JSON.stringify({ version: 1, label }));
  writeFileSync(join(dataDir, "memory", "notes.json"), JSON.stringify({ version: 1, label }));
  const run = (args: string[]) => spawnSync(process.execPath, [fileURLToPath(new URL("../src/main.ts", import.meta.url)), "data", ...args], { encoding: "utf8", timeout: 15000, env: { PATH: process.env.PATH ?? "", HOME: home, USERPROFILE: home, MERMAIDE_TEST: "1", MERMAIDE_KEYCHAIN: "memory" } });
  return { root, configDir, dataDir, run, flags: ["--config-dir", configDir, "--data-dir", dataDir, "--json"] };
}

it("exports, inspects, imports with an approved manifest, and undoes through the real CLI", () => {
  const source = fixture("source"), target = fixture("target"), archive = join(source.root, "saved.mermaide-backup");
  const saved = source.run(["export", archive, ...source.flags]); expect(saved.status, saved.stderr).toBe(0);
  const receipt = JSON.parse(saved.stdout) as { files: number; manifestSha256: string }; expect(receipt.files).toBe(2);
  const inspected = source.run(["inspect", archive, "--json"]); expect(inspected.status, inspected.stderr).toBe(0);
  expect(JSON.parse(inspected.stdout).manifestSha256).toBe(receipt.manifestSha256);
  const unapproved = target.run(["import", archive, ...target.flags, "--overwrite"]); expect(unapproved.status).toBe(2);
  expect(JSON.parse(readFileSync(join(target.configDir, "preferences.json"), "utf8")).label).toBe("target");
  const imported = target.run(["import", archive, ...target.flags, "--overwrite", "--approve", receipt.manifestSha256]); expect(imported.status, imported.stderr).toBe(0);
  expect(JSON.parse(readFileSync(join(target.dataDir, "memory", "notes.json"), "utf8")).label).toBe("source");
  const undone = target.run(["undo", JSON.parse(imported.stdout).recoveryId, ...target.flags]); expect(undone.status, undone.stderr).toBe(0);
  expect(JSON.parse(readFileSync(join(target.dataDir, "memory", "notes.json"), "utf8")).label).toBe("target");
  expect(JSON.parse(target.run(["recover", ...target.flags]).stdout)).toMatchObject({ recovered: false });
}, 30000);

it("refuses a future telemetry database before replacing any existing target data", () => {
  const source = fixture("source"), target = fixture("target"), path = join(source.dataDir, "telemetry.db");
  const db = new Database(path); db.pragma("user_version=9999"); db.exec("CREATE TABLE schema_migrations(version INTEGER PRIMARY KEY,name TEXT,applied_at TEXT); INSERT INTO schema_migrations VALUES (9999,'future','2026-11-03'); CREATE TABLE fixture(value TEXT)"); db.close();
  const archive = join(source.root, "future.mermaide-backup"), saved = source.run(["export", archive, ...source.flags]); expect(saved.status, saved.stderr).toBe(0);
  const result = target.run(["import", archive, ...target.flags, "--overwrite", "--approve", JSON.parse(saved.stdout).manifestSha256]);
  expect(result.status).toBe(1); expect(result.stderr).toMatch(/newer|9999|supported/i);
  expect(JSON.parse(readFileSync(join(target.configDir, "preferences.json"), "utf8")).label).toBe("target");
  expect(JSON.parse(readFileSync(join(target.dataDir, "memory", "notes.json"), "utf8")).label).toBe("target");
  expect(existsSync(join(target.dataDir, "telemetry.db"))).toBe(false);
}, 30000);
