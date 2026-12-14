import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";

const directories: string[] = [];
afterEach(() => directories.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true })));

it("does not certify a legacy receipt", async () => {
  const api = await import("../src/evidence.ts");
  const dir = mkdtempSync(join(tmpdir(), "evidence-")); directories.push(dir);
  expect(new api.EvidenceStore(dir).get("a".repeat(64))).toBeUndefined();
});

it("stores immutable evidence and fails closed on corruption", async () => {
  const api = await import("../src/evidence.ts");
  const dir = mkdtempSync(join(tmpdir(), "evidence-")); directories.push(dir);
  const key = api.receiptEvidenceKey({ root: ".kiro/specs", spec: "demo", task: "1", sessionId: "session", startedAt: "2026-11-02T00:00:00.000Z" });
  const evidence: import("../src/evidence.ts").VerificationEvidence = { version: 1, id: key, receiptKey: key, approvedInputs: { tasks: null }, checkedInputs: { tasks: "b".repeat(64) }, source: { revision: null, contentSha256: "c".repeat(64), complete: true }, platform: { os: process.platform, arch: process.arch, node: process.version }, at: "2026-11-02T00:00:00.000Z", outcome: "passed", commands: [], claims: [] };
  const store = new api.EvidenceStore(dir);
  store.put(evidence);
  expect(store.get(key)).toEqual(evidence);
  expect(() => store.put({ ...evidence, outcome: "failed" })).toThrow();
  expect(JSON.parse(readFileSync(join(dir, `${key}.json`), "utf8"))).toEqual(evidence);
  writeFileSync(join(dir, `${key}.json`), '{"version":1}');
  expect(store.get(key)).toBeUndefined();
  expect(store.get("../outside")).toBeUndefined();
});

it("normalizes task markers and refuses a spec folder symlink outside its boundary", async () => {
  const { normalizedCheckedInputs } = await import("../src/evidence.ts");
  const dir = mkdtempSync(join(tmpdir(), "evidence-inputs-")); directories.push(dir);
  const spec = join(dir, "spec"); mkdirSync(spec);
  writeFileSync(join(spec, "tasks.md"), "- [ ] 1. Work\n");
  const before = normalizedCheckedInputs(spec, () => ({ allowed: true }));
  writeFileSync(join(spec, "tasks.md"), "- [x] 1. Work\n");
  expect(normalizedCheckedInputs(spec, () => ({ allowed: true }))).toEqual(before);
  const link = join(dir, "link"); symlinkSync(spec, link);
  expect(() => normalizedCheckedInputs(link, () => ({ allowed: true }))).toThrow();
});
