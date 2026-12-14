import { afterEach, expect, it } from "vitest";
import { mkdtempSync, rmSync, readFileSync, statSync, mkdirSync, symlinkSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readRetention, writeRetention } from "../src/lifecycle/settings.ts";

const dirs: string[] = [];
afterEach(() => { dirs.splice(0).forEach(dir => rmSync(dir, { recursive: true, force: true })); });
function roots() { const configDir = realpathSync(mkdtempSync(join(tmpdir(), "mermaide-retention-"))); dirs.push(configDir); return { configDir, dataDir: join(configDir, "data") }; }

it("uses the accepted defaults without creating files merely to inspect settings", () => {
  const input = roots();
  expect(readRetention(input)).toEqual({ version: 1, revision: 0, sessionsDays: 180, telemetryDays: null, snapshots: { count: 50, days: 7, maxBytes: 2 * 1024 ** 3 }, toolOutputDays: 14, docsCacheDays: 90 });
  expect(() => statSync(input.dataDir)).toThrow();
});

it("persists an explicit policy atomically with private permissions and stale-revision protection", () => {
  const input = roots();
  const saved = writeRetention(input, { sessionsDays: 30, telemetryDays: 90, snapshots: { count: 10, days: 3, maxBytes: 1024 }, toolOutputDays: 0 }, 0);
  expect(saved).toMatchObject({ revision: 1, sessionsDays: 30, telemetryDays: 90, toolOutputDays: 0, docsCacheDays: 90 });
  expect(readRetention(input)).toEqual(saved);
  const path = join(input.dataDir, "lifecycle", "retention.json"), before = readFileSync(path, "utf8");
  if (process.platform !== "win32") expect(statSync(path).mode & 0o777).toBe(0o600);
  expect(() => writeRetention(input, { sessionsDays: 10 }, 0)).toThrow(/revision/i);
  expect(readFileSync(path, "utf8")).toBe(before);
  expect(() => writeRetention(input, { sessionsDays: -1 }, 1)).toThrow();
  expect(() => writeRetention(input, { snapshots: { count: 1, days: 1, maxBytes: Infinity } }, 1)).toThrow();
  expect(readRetention(input)).toEqual(saved);
});

it("refuses dangling policy and lock links before creating any outside file", () => {
  const input = roots(), outside = roots();
  mkdirSync(input.dataDir, { recursive: true });
  symlinkSync(join(outside.configDir, "missing"), join(input.dataDir, "lifecycle"), "dir");
  expect(() => readRetention(input)).toThrow(/link|directory/i);
  expect(() => writeRetention(input, { sessionsDays: 30 }, 0)).toThrow(/link|directory/i);
  rmSync(join(input.dataDir, "lifecycle")); mkdirSync(join(input.dataDir, "lifecycle"));
  symlinkSync(join(outside.configDir, "outside-lock"), join(input.dataDir, "lifecycle", "retention.lock.db"));
  expect(() => writeRetention(input, { sessionsDays: 30 }, 0)).toThrow(/lock|link/i);
  expect(() => statSync(join(outside.configDir, "outside-lock"))).toThrow();
});

it("refuses linked policy directories without writing outside the data root", () => {
  const input = roots(), outside = roots(); mkdirSync(input.dataDir, { recursive: true });
  symlinkSync(outside.configDir, join(input.dataDir, "lifecycle"), "dir");
  expect(() => readRetention(input)).toThrow(/link|directory/i);
  expect(() => writeRetention(input, { sessionsDays: 30 }, 0)).toThrow(/link|directory/i);
  expect(() => statSync(join(outside.configDir, "retention.json"))).toThrow();
});
