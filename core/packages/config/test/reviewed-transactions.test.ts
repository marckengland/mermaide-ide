import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import * as config from "../src/index.ts";

const directories: string[] = [];
afterEach(() => directories.splice(0).forEach((directory) => rmSync(directory, { recursive: true, force: true })));
function fixture(write?: (file: string, content: Buffer) => void) {
  const directory = realpathSync(mkdtempSync(path.join(tmpdir(), "reviewed-config-"))); directories.push(directory);
  const workspace = path.join(directory, "workspace"), home = path.join(directory, "home"), mermaideRoot = path.join(workspace, ".mermaide"), targetRoot = path.join(mermaideRoot, "skills/test-skill");
  mkdirSync(workspace); mkdirSync(home);
  const gate = new config.SafetyGate({ workspace, home, userConfigDir: path.join(home, ".mermaide"), dataDir: path.join(directory, "private"), workspaceTrusted: true });
  const transactions = new config.ReviewedConfigTransactions({ gate, mermaideRoot, ...(write ? { write } : {}) });
  const source = { kind: "folder" as const, location: path.join(workspace, "source"), ref: null, revision: "frozen-r1", sha256: "a".repeat(64) };
  const activation = { mode: "manual" as const, patterns: [], reason: "User-selected manual mode" };
  const request = { operation: "install" as const, id: "skill:test-skill", kind: "skill" as const, scope: "workspace" as const, targetRoot, source, files: { "SKILL.md": "---\nname: test-skill\ndescription: Reviewed testing procedure.\n---\nUse project checks.\n" }, activation, sourceIdentity: "source-r1" };
  const apply = (plan: Awaited<ReturnType<typeof transactions.prepare>>, changes = {}) => transactions.apply({ planId: plan.planId, approvalHash: plan.approvalHash, currentSourceIdentity: plan.sourceIdentity, reviewed: true, ...changes });
  return { directory, workspace, home, mermaideRoot, targetRoot, gate, transactions, request, apply };
}

it("stages without mutating installed content and binds source, target, activation and lock inputs", async () => {
  expect(config).toHaveProperty("ReviewedConfigTransactions");
  const h = fixture(); const plan = await h.transactions.prepare(h.request);
  expect(plan.changes).toContainEqual(expect.objectContaining({ path: "SKILL.md", beforeSha256: null }));
  expect(h.gate.installed(h.request.id)).toBeUndefined();
  await expect(h.apply(plan, { currentSourceIdentity: "source-r2" })).rejects.toThrow(/source|changed|stale/i);
  expect(h.gate.installed(h.request.id)).toBeUndefined();
  const applied = await h.apply(plan);
  expect(applied.applied).toBe(true);
  expect(readFileSync(path.join(h.targetRoot, "SKILL.md"), "utf8")).toBe(h.request.files["SKILL.md"]);
  expect(config.readLock(h.mermaideRoot).items).toContainEqual(expect.objectContaining({ id: `reviewed:${h.request.id}`, kind: "skill", findingsHash: plan.scan.findingsHash }));
  expect(h.gate.installed(h.request.id)?.activation.mode).toBe("manual");
  expect(h.gate.isApproved({ kind: "skill", id: h.request.id, scope: "workspace", source: { connector: "mermaide", path: path.join(h.targetRoot, "SKILL.md") }, data: {} })).toBe(true);
});

it("refuses manual conflicts, changed targets and newer read-only locks without partial writes", async () => {
  const h = fixture(); mkdirSync(h.targetRoot, { recursive: true }); writeFileSync(path.join(h.targetRoot, "SKILL.md"), "Manual content");
  const conflict = await h.transactions.prepare(h.request);
  expect(conflict.conflicts.length).toBeGreaterThan(0);
  await expect(h.apply(conflict, { resolveConflicts: true })).rejects.toThrow(/conflict|manual/i);
  const reviewed = await h.transactions.prepare({ ...h.request, replaceManual: true });
  writeFileSync(path.join(h.targetRoot, "SKILL.md"), "Newer manual content");
  await expect(h.apply(reviewed)).rejects.toThrow(/target|changed|stale/i);
  expect(readFileSync(path.join(h.targetRoot, "SKILL.md"), "utf8")).toBe("Newer manual content");
  writeFileSync(path.join(h.mermaideRoot, "lock.json"), '{"version":2,"items":[]}');
  await expect(h.transactions.prepare({ ...h.request, replaceManual: true })).rejects.toThrow(/newer|read.only/i);
});

it("rolls back an interrupted apply and restores approved cached source and activation offline", async () => {
  const h = fixture(); await h.apply(await h.transactions.prepare(h.request));
  const first = h.gate.installed(h.request.id)!;
  const update = await h.transactions.prepare({ ...h.request, operation: "update", sourceIdentity: "source-r2", source: { ...h.request.source, revision: "frozen-r2" }, files: { "SKILL.md": h.request.files["SKILL.md"] + "Updated content.\n" } });
  await h.apply(update);
  const restore = await h.transactions.prepareRestore({ id: h.request.id, versionId: first.versionId });
  await h.apply(restore);
  expect(readFileSync(path.join(h.targetRoot, "SKILL.md"), "utf8")).toBe(h.request.files["SKILL.md"]);
  expect(h.gate.installed(h.request.id)?.source.revision).toBe("frozen-r1");
  expect(h.gate.installed(h.request.id)?.activation).toEqual(h.request.activation);
  const latest = h.gate.installed(h.request.id)!;
  const version = latest.versions.find((entry) => entry.id === first.versionId)!;
  rmSync(path.join(h.gate.base.dir!, version.snapshot.files["SKILL.md"]!.sha256));
  await expect(h.transactions.prepareRestore({ id: h.request.id, versionId: first.versionId })).rejects.toThrow(/unavailable|changed/i);
  expect(readFileSync(path.join(h.targetRoot, "SKILL.md"), "utf8")).toBe(h.request.files["SKILL.md"]);
});

it("restores every original file and lock after a target write fails", async () => {
  let writes = 0;
  const h = fixture((file, bytes) => { if (++writes === 2) throw new Error("Fixture write failure"); config.writeAtomic(file, bytes); });
  mkdirSync(h.targetRoot, { recursive: true }); writeFileSync(path.join(h.targetRoot, "SKILL.md"), "Original manual source");
  const beforeLock = '{"version":1,"items":[]}\n'; writeFileSync(path.join(h.mermaideRoot, "lock.json"), beforeLock);
  const plan = await h.transactions.prepare({ ...h.request, replaceManual: true, files: { ...h.request.files, "scripts/check.sh": "echo ready\n" } });
  await expect(h.apply(plan)).rejects.toThrow(/write failure/i);
  expect(readFileSync(path.join(h.targetRoot, "SKILL.md"), "utf8")).toBe("Original manual source");
  expect(readFileSync(path.join(h.mermaideRoot, "lock.json"), "utf8")).toBe(beforeLock);
  expect(h.gate.installed(h.request.id)).toBeUndefined();
});

it("exports explicit files without reading, copying or modifying unlisted credentials", async () => {
  const h = fixture(); const targetRoot = path.join(h.home, ".codex"); mkdirSync(targetRoot);
  writeFileSync(path.join(targetRoot, "auth.json"), "PRIVATE_CREDENTIAL_MUST_NOT_BE_CACHED");
  const plan = await h.transactions.prepare({ ...h.request, operation: "export", kind: "instructions", id: "instructions:export", targetRoot, ownedTree: false, files: { "AGENTS.md": "Reviewed instructions only.\n" } });
  await h.apply(plan);
  expect(readFileSync(path.join(targetRoot, "AGENTS.md"), "utf8")).toBe("Reviewed instructions only.\n");
  expect(readFileSync(path.join(targetRoot, "auth.json"), "utf8")).toBe("PRIVATE_CREDENTIAL_MUST_NOT_BE_CACHED");
  expect(plan.changes.map((change) => change.path)).toEqual(["AGENTS.md"]);
});

it("requires explicit replacement consent for a previously installed target edited before preview", async () => {
  const h = fixture(); await h.apply(await h.transactions.prepare(h.request));
  const main = path.join(h.targetRoot, "SKILL.md"); writeFileSync(main, "User customization preserved until explicit replacement\n");
  const request = { ...h.request, operation: "update" as const, sourceIdentity: "source-r2", source: { ...h.request.source, revision: "frozen-r2" }, files: { "SKILL.md": h.request.files["SKILL.md"] + "Upstream update.\n" } };
  const plan = await h.transactions.prepare(request);
  expect(plan.conflicts).toContainEqual(expect.stringMatching(/manual|custom|edited|modified/i));
  await expect(h.apply(plan, { resolveConflicts: true })).rejects.toThrow(/manual|conflict/i);
  expect(readFileSync(main, "utf8")).toBe("User customization preserved until explicit replacement\n");
  const replacing = await h.transactions.prepare({ ...request, replaceManual: true });
  expect(replacing.conflicts).toEqual([]); await h.apply(replacing);
  expect(readFileSync(main, "utf8")).toBe(request.files["SKILL.md"]);
});
