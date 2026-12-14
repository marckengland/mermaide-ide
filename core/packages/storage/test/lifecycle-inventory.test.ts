import { afterEach, expect, it } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, symlinkSync, linkSync, realpathSync, chmodSync, lstatSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inspectStorage } from "../src/lifecycle/inventory.ts";

const dirs: string[] = [];
afterEach(() => { dirs.splice(0).forEach(dir => rmSync(dir, { recursive: true, force: true })); });
function fixture() {
  const configDir = realpathSync(mkdtempSync(join(tmpdir(), "mermaide-storage-inventory-")));
  dirs.push(configDir); const dataDir = join(configDir, "data"); mkdirSync(dataDir);
  const file = (path: string, content: string) => { mkdirSync(join(path, ".."), { recursive: true }); writeFileSync(path, content); };
  return { configDir, dataDir, file };
}

it("reports all seven owned categories without counting nested config/data roots twice", async () => {
  const roots = fixture();
  const entries = { sessions: "workspaces/hash/core.db", telemetry: "telemetry.db", snapshots: "snapshot/hash/object", tool_output: "tool-output/hash/result", code_graph: "graph/hash/index", docs_cache: "docs/npm/example/1/readme", agents: "agents/example/model" };
  for (const [category, path] of Object.entries(entries)) roots.file(join(roots.dataDir, path), category);
  roots.file(join(roots.configDir, "models.yaml"), "user-config");
  const report = await inspectStorage(roots);
  expect(report.categories.map(row => row.category).sort()).toEqual(Object.keys(entries).sort());
  for (const [category] of Object.entries(entries)) {
    expect(report.categories.find(row => row.category === category)).toMatchObject({ status: "ready", files: 1, logicalBytes: Buffer.byteLength(category) });
  }
  expect(report.other.logicalBytes).toBe(Buffer.byteLength("user-config"));
  expect(report.totalLogicalBytes).toBe(Object.keys(entries).reduce((sum, category) => sum + Buffer.byteLength(category), Buffer.byteLength("user-config")));
});

it("does not walk linked directories or count a hard-linked file's allocated blocks twice", async () => {
  const roots = fixture();
  roots.file(join(roots.dataDir, "docs", "owned"), "owned");
  const outside = realpathSync(mkdtempSync(join(tmpdir(), "mermaide-storage-outside-"))); dirs.push(outside);
  roots.file(join(outside, "private"), "outside source must not be walked");
  symlinkSync(outside, join(roots.dataDir, "docs", "outside"), "dir");
  linkSync(join(roots.dataDir, "docs", "owned"), join(roots.dataDir, "docs", "alias"));
  const report = await inspectStorage(roots);
  const docs = report.categories.find(row => row.category === "docs_cache")!;
  expect(docs.status).toBe("ready"); expect(docs.files).toBe(2); expect(docs.links).toBe(1);
  expect(docs.logicalBytes).toBe(10);
  expect(docs.bytes).toBeGreaterThanOrEqual(5);
  const stat = lstatSync(join(roots.dataDir, "docs", "owned"));
  expect(docs.bytes).toBe(process.platform === "win32" ? stat.size : stat.blocks * 512);
  expect(report.entries.some(entry => entry.relativePath.includes("outside/private"))).toBe(false);
  expect(report.entries.filter(entry => entry.kind === "file").map(entry => entry.relativePath).sort()).toEqual(["docs/alias", "docs/owned"]);
});

it("reports missing owned paths as empty and bounded incomplete inventory as unavailable", async () => {
  const roots = fixture();
  const empty = await inspectStorage(roots);
  expect(empty.categories.every(row => row.status === "ready" && row.bytes === 0 && row.files === 0)).toBe(true);
  roots.file(join(roots.dataDir, "docs", "a"), "one");
  roots.file(join(roots.dataDir, "docs", "b"), "two");
  const limited = await inspectStorage(roots, { maxEntries: 1 });
  expect(limited.complete).toBe(false); expect(limited.totalBytes).toBeNull();
  expect(limited.categories.some(row => row.status === "unavailable" && row.bytes === null)).toBe(true);
});

it.skipIf(process.platform === "win32" || process.getuid?.() === 0)("keeps unreadable data-root categories unavailable instead of reporting zero", async () => {
  const roots = fixture(); roots.file(join(roots.dataDir, "docs", "private"), "data");
  chmodSync(roots.dataDir, 0);
  try {
    const report = await inspectStorage(roots);
    expect(report.complete).toBe(false);
    expect(report.categories.every(row => row.status === "unavailable" && row.bytes === null)).toBe(true);
  } finally { chmodSync(roots.dataDir, 0o700); }
});

it("reads fresh sizes and treats a symlink in place of an owned root as protected", async () => {
  const roots = fixture();
  roots.file(join(roots.dataDir, "docs", "file"), "short");
  expect((await inspectStorage(roots)).categories.find(row => row.category === "docs_cache")?.logicalBytes).toBe(5);
  roots.file(join(roots.dataDir, "docs", "file"), "longer content");
  expect((await inspectStorage(roots)).categories.find(row => row.category === "docs_cache")?.logicalBytes).toBe(14);
  rmSync(join(roots.dataDir, "docs"), { recursive: true });
  symlinkSync(roots.configDir, join(roots.dataDir, "docs"), "dir");
  const report = await inspectStorage(roots);
  expect(report.categories.find(row => row.category === "docs_cache")).toMatchObject({ status: "unavailable", bytes: null, links: 1 });
});
