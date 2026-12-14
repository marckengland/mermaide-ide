import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import * as config from "../src/index.ts";

const directories: string[] = [];
afterEach(() => directories.splice(0).forEach(directory => rmSync(directory, { recursive: true, force: true })));
function fixture(write?: (file: string, content: Buffer) => void) {
  const directory = realpathSync(mkdtempSync(path.join(tmpdir(), "pearl-install-"))); directories.push(directory);
  const workspace = path.join(directory, "workspace"), home = path.join(directory, "home"), mermaideRoot = path.join(workspace, ".mermaide"), targetRoot = path.join(mermaideRoot, "pearls/kit"); mkdirSync(workspace); mkdirSync(home);
  const gate = new config.SafetyGate({ workspace, home, userConfigDir: path.join(home, ".mermaide"), dataDir: path.join(directory, "private"), workspaceTrusted: true });
  const transactions = new config.ReviewedConfigTransactions({ gate, mermaideRoot, ...(write ? { write } : {}) });
  const request = { operation: "install" as const, id: "pearl:kit", kind: "pearl" as const, scope: "workspace" as const, targetRoot, source: { kind: "folder" as const, location: path.join(workspace, "source"), ref: null, revision: null, sha256: "a".repeat(64) }, activation: { mode: "manual" as const, patterns: [], reason: "Explicit install" }, sourceIdentity: "source-r1" };
  const apply = (plan: config.ReviewedConfigPlan) => transactions.apply({ planId: plan.planId, approvalHash: plan.approvalHash, currentSourceIdentity: plan.sourceIdentity, reviewed: true });
  return { workspace, targetRoot, mermaideRoot, gate, transactions, request, apply };
}

it.each(["__proto__", "constructor"])("binds the %s resource to preview, deletion, restore and later admission", async file => {
  const h = fixture(), files = Object.fromEntries([["PEARL.md", native], [file, script]]);
  const plan = await h.transactions.prepare({ ...h.request, files });
  expect(Object.hasOwn(plan.after.files, file)).toBe(true);
  expect(Object.hasOwn(plan.scan.hashes, file)).toBe(true);
  const installed = await h.apply(plan);
  const item: config.ConfigItem = { kind: "pearl", id: "pearl:kit", scope: "workspace", source: { connector: "mermaide", path: path.join(h.targetRoot, "PEARL.md") }, data: {} };
  expect(h.gate.isApproved(item)).toBe(true); expect(h.gate.approvedFile(item, file)?.toString("utf8")).toBe(script);
  const update = await h.transactions.prepare({ ...h.request, operation: "update", sourceIdentity: "remove-resource", files: { "PEARL.md": native } });
  await h.apply(update); expect(existsSync(path.join(h.targetRoot, file))).toBe(false);
  const restore = await h.transactions.prepareRestore({ id: h.request.id, versionId: installed.installation!.versionId }); await h.apply(restore);
  expect(h.gate.approvedFile(item, file)?.toString("utf8")).toBe(script);
  writeFileSync(path.join(h.targetRoot, file), "Changed resource."); expect(h.gate.isApproved(item)).toBe(false);
});
const native = "---\nname: kit\ndescription: Test helpers\nkeywords: [test]\n---\nUse owned helpers.";
const script = "process.stdin.resume();\n";

it("admits an existing multi-file skill regardless of filesystem enumeration order", async () => {
  const h = fixture(), targetRoot = path.join(h.mermaideRoot, "skills/review");
  const plan = await h.transactions.prepare({ ...h.request, id: "skill:review", kind: "skill", targetRoot, files: { "SKILL.md": "---\nname: review\ndescription: Review work.\n---\nRead references.", "references/guide.md": "Owned reference." } });
  await expect(h.apply(plan)).resolves.toMatchObject({ applied: true });
  const item: config.ConfigItem = { kind: "skill", id: "skill:review", scope: "workspace", source: { connector: "mermaide", path: path.join(targetRoot, "SKILL.md") }, data: {} };
  expect(h.gate.isApproved(item)).toBe(true);
  writeFileSync(path.join(targetRoot, "references/guide.md"), "Changed reference."); expect(h.gate.isApproved(item)).toBe(false);
});

it("reviews safe executable intent before writing and restores the approved file modes", async () => {
  const h = fixture();
  const plan = await h.transactions.prepare({ ...h.request, files: { "PEARL.md": native, "bin/server.mjs": script }, modes: { "PEARL.md": 0o600, "bin/server.mjs": 0o700 } });
  expect(existsSync(h.targetRoot)).toBe(false);
  expect(plan.after.files["bin/server.mjs"]?.mode).toBe(0o700);
  expect(plan.changes.find(change => change.path === "bin/server.mjs")).toMatchObject({ beforeMode: null, afterMode: 0o700 });
  const installed = await h.apply(plan); expect(installed.installation).not.toBeNull();
  expect(statSync(path.join(h.targetRoot, "bin/server.mjs")).mode & 0o777).toBe(0o700);
  const versionId = installed.installation!.versionId;
  chmodSync(path.join(h.targetRoot, "bin/server.mjs"), 0o600);
  const restore = await h.transactions.prepareRestore({ id: h.request.id, versionId });
  expect(restore.changes.find(change => change.path === "bin/server.mjs")).toMatchObject({ beforeMode: 0o600, afterMode: 0o700 });
  await h.apply(restore); expect(readFileSync(path.join(h.targetRoot, "bin/server.mjs"), "utf8")).toBe(script); expect(statSync(path.join(h.targetRoot, "bin/server.mjs")).mode & 0o777).toBe(0o700);
});

it("installs and admits an original nested Claude manifest and cached resources without adding PEARL.md", async () => {
  const h = fixture(), manifest = JSON.stringify({ name: "kit", description: "Original plugin" });
  const plan = await h.transactions.prepare({ ...h.request, entryFile: ".claude-plugin/plugin.json", files: { ".claude-plugin/plugin.json": manifest, "scripts/check.mjs": script }, modes: { "scripts/check.mjs": 0o600 } });
  await h.apply(plan);
  expect(existsSync(path.join(h.targetRoot, "PEARL.md"))).toBe(false); expect(readFileSync(path.join(h.targetRoot, ".claude-plugin/plugin.json"), "utf8")).toBe(manifest);
  const item: config.ConfigItem = { kind: "pearl", id: "pearl:kit", scope: "workspace", source: { connector: "mermaide", path: path.join(h.targetRoot, ".claude-plugin/plugin.json") }, data: {} };
  expect(h.gate.isApproved(item)).toBe(true); expect(h.gate.approvedText(item)).toBe(manifest);
  const alias = path.join(h.workspace, "bundle-alias"); symlinkSync(h.targetRoot, alias, "junction");
  const aliased = { ...item, source: { ...item.source, path: path.join(alias, ".claude-plugin/plugin.json") } };
  expect(h.gate.isApproved(aliased)).toBe(true); expect(h.gate.approvedText(aliased)).toBe(manifest);
  expect(h.gate.approvedFile(item, "scripts/check.mjs")?.toString("utf8")).toBe(script); expect(h.gate.approvedFile(item, "../outside")).toBeUndefined();
  const snapshot = h.gate.approvedSnapshot(item); expect(snapshot?.root).toBe(h.targetRoot);
  if (!snapshot) throw new Error("Missing admitted snapshot");
  (snapshot.files as Record<string, unknown>)["scripts/check.mjs"] = { sha256: "f".repeat(64), mode: 0o700 };
  expect(h.gate.isApproved(item)).toBe(true);
  writeFileSync(path.join(h.targetRoot, "scripts/check.mjs"), "Changed script."); expect(h.gate.approvedFile(item, "scripts/check.mjs")).toBeUndefined();
});

it("refuses unsafe requested modes and source or target changes without altering the installation", async () => {
  const h = fixture();
  await expect(h.transactions.prepare({ ...h.request, files: { "PEARL.md": native }, modes: { "PEARL.md": 0o4777 } })).rejects.toThrow(/mode|permission/i);
  await expect(h.transactions.prepare({ ...h.request, entryFile: "../outside", files: { "PEARL.md": native } })).rejects.toThrow(/manifest|entry|path/i);
  const plan = await h.transactions.prepare({ ...h.request, files: { "PEARL.md": native }, modes: { "PEARL.md": 0o600 } });
  await expect(h.transactions.apply({ planId: plan.planId, approvalHash: plan.approvalHash, currentSourceIdentity: "changed-source", reviewed: true })).rejects.toThrow(/source changed/i);
  expect(existsSync(h.targetRoot)).toBe(false);
});

it("retains the old tree and executable modes when a later update write fails", async () => {
  const h = fixture(), initial = await h.transactions.prepare({ ...h.request, files: { "PEARL.md": native, "bin/server.mjs": script }, modes: { "PEARL.md": 0o600, "bin/server.mjs": 0o700 } });
  await h.apply(initial);
  let fail = true;
  const broken = new config.ReviewedConfigTransactions({ gate: h.gate, mermaideRoot: h.mermaideRoot, write: (file, content) => { if (fail && file.endsWith("server.mjs")) { fail = false; throw new Error("Injected update failure"); } mkdirSync(path.dirname(file), { recursive: true }); writeFileSync(file, content); } });
  const update = await broken.prepare({ ...h.request, operation: "update", sourceIdentity: "source-r2", files: { "PEARL.md": native + "\nUpdated.", "bin/server.mjs": "process.exit(0);\n" }, modes: { "PEARL.md": 0o600, "bin/server.mjs": 0o600 } });
  await expect(broken.apply({ planId: update.planId, approvalHash: update.approvalHash, currentSourceIdentity: update.sourceIdentity, reviewed: true })).rejects.toThrow(/Injected update failure/);
  expect(readFileSync(path.join(h.targetRoot, "PEARL.md"), "utf8")).toBe(native); expect(readFileSync(path.join(h.targetRoot, "bin/server.mjs"), "utf8")).toBe(script); expect(statSync(path.join(h.targetRoot, "bin/server.mjs")).mode & 0o777).toBe(0o700);
});
