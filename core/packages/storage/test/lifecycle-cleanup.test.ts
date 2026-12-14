import { afterEach, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { prepareCleanup, applyCleanup } from "../src/lifecycle/cleanup.ts";
import { restoreDataBackup } from "../src/lifecycle/restore.ts";
import { writeRetention } from "../src/lifecycle/settings.ts";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "mermaide-clean-"))); dirs.push(root);
  const configDir = join(root, "config"), dataDir = join(configDir, "data"); mkdirSync(dataDir, { recursive: true });
  const put = (name: string, value = "saved output", age = 30) => { const file = join(dataDir, name); mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, value); const at = new Date(Date.now() - age * 86_400_000); utimesSync(file, at, at); return file; };
  return { root, dataDir, configDir, put };
}
it("previews one category without deletion, retains new files, and can undo a reviewed cleanup", async () => {
  const roots = fixture(), old = roots.put("tool-output/old.txt"), fresh = roots.put("tool-output/new.txt", "fresh", 1), agent = roots.put("agents/custom.md");
  const plan = await prepareCleanup(roots, { category: "tool_output", mode: "retention" });
  expect(plan.candidates.map(x => x.path)).toEqual(["tool-output/old.txt"]);
  expect(plan.notice).toMatch(/restor|backup/i); expect(readFileSync(old, "utf8")).toBe("saved output");
  await expect(applyCleanup(roots, { planId: plan.id, approvalHash: "0".repeat(64), confirmed: true, recovery: "keep" })).rejects.toThrow(/review|hash/i);
  await expect(applyCleanup(roots, { planId: plan.id, approvalHash: plan.approvalHash, confirmed: false, recovery: "keep" })).rejects.toThrow(/confirm/i);
  const added = roots.put("tool-output/after-preview.txt");
  const receipt = await applyCleanup(roots, { planId: plan.id, approvalHash: plan.approvalHash, confirmed: true, recovery: "keep" });
  expect(existsSync(old)).toBe(false); expect(existsSync(fresh)).toBe(true); expect(existsSync(agent)).toBe(true); expect(existsSync(added)).toBe(true);
  expect(receipt.recoverableBytes).toBeGreaterThan(0); expect(receipt.reclaimedBytes).toBe(0);
  await restoreDataBackup(roots, receipt.recoveryId!); expect(readFileSync(old, "utf8")).toBe("saved output");
});
it("refuses stale content, symlink replacements and policy revisions before deleting anything", async () => {
  const roots = fixture(), file = roots.put("docs/entry.txt"), outside = join(roots.root, "outside.txt"); writeFileSync(outside, "outside");
  const plan = await prepareCleanup(roots, { category: "docs_cache", mode: "all" });
  rmSync(file); symlinkSync(outside, file);
  await expect(applyCleanup(roots, { planId: plan.id, approvalHash: plan.approvalHash, confirmed: true, recovery: "keep" })).rejects.toThrow(/link|changed/i);
  expect(readFileSync(outside, "utf8")).toBe("outside"); rmSync(file); roots.put("docs/entry.txt", "changed");
  await expect(applyCleanup(roots, { planId: plan.id, approvalHash: plan.approvalHash, confirmed: true, recovery: "keep" })).rejects.toThrow(/changed/i);
  const second = await prepareCleanup(roots, { category: "docs_cache", mode: "all" }); writeRetention(roots, { docsCacheDays: 7 }, 0);
  await expect(applyCleanup(roots, { planId: second.id, approvalHash: second.approvalHash, confirmed: true, recovery: "keep" })).rejects.toThrow(/policy|revision/i);
  expect(readFileSync(file, "utf8")).toBe("changed");
});
it("rolls back partial deletion on cancellation and only reports permanent removal as reclaimed", async () => {
  const content = "saved output".repeat(100_000);
  const roots = fixture(), a = roots.put("graph/a.bin", content), b = roots.put("graph/b.bin", content);
  const plan = await prepareCleanup(roots, { category: "code_graph", mode: "all" }); const stop = new AbortController();
  await expect(applyCleanup(roots, { planId: plan.id, approvalHash: plan.approvalHash, confirmed: true, recovery: "keep", signal: stop.signal, onProgress: () => stop.abort() })).rejects.toThrow(/cancel|stop/i);
  expect(readFileSync(a, "utf8")).toBe(content); expect(readFileSync(b, "utf8")).toBe(content);
  const next = await prepareCleanup(roots, { category: "code_graph", mode: "all" });
  const done = await applyCleanup(roots, { planId: next.id, approvalHash: next.approvalHash, confirmed: true, recovery: "discard" });
  expect(done.recoveryId).toBeNull(); expect(done.recoverableBytes).toBe(0); expect(done.reclaimedBytes).toBeGreaterThan(0);
});
it("shows empty future categories and refuses to treat database categories as ordinary files", async () => {
  const roots = fixture();
  for (const category of ["agents", "docs_cache", "code_graph", "tool_output"] as const) expect((await prepareCleanup(roots, { category, mode: "all" })).candidates).toEqual([]);
  roots.put("telemetry.db", "not a database");
  await expect(prepareCleanup(roots, { category: "telemetry", mode: "all" })).rejects.toThrow(/adapter/i);
});

it("applies docs last-use age and refuses a same-content inode replacement during execution", async () => {
  const roots=fixture(), expired=roots.put("docs/old.txt","old cache",200), fresh=roots.put("docs/fresh.txt","recent cache",1);
  const docs=await prepareCleanup(roots,{category:"docs_cache",mode:"retention"});
  expect(docs.candidates.map(x=>x.path)).toEqual(["docs/old.txt"]);
  await applyCleanup(roots,{planId:docs.id,approvalHash:docs.approvalHash,confirmed:true,recovery:"keep"});
  expect(existsSync(expired)).toBe(false);expect(readFileSync(fresh,"utf8")).toBe("recent cache");
  const first=roots.put("agents/a.md","one"),second=roots.put("agents/b.md","two");
  const plan=await prepareCleanup(roots,{category:"agents",mode:"all"});
  await expect(applyCleanup(roots,{planId:plan.id,approvalHash:plan.approvalHash,confirmed:true,recovery:"keep",onProgress: count=>{if(count===1){rmSync(second);roots.put("agents/b.md","two");}}})).rejects.toThrow(/changed/i);
  expect(readFileSync(first,"utf8")).toBe("one");expect(readFileSync(second,"utf8")).toBe("two");
});

it("supports a missing custom configuration root while inspection remains read-only",async()=>{
  const roots=fixture();const configDir=join(roots.root,"not-created-config");roots.put("graph/old","cache");
  const selected={dataDir:roots.dataDir,configDir};
  expect(existsSync(configDir)).toBe(false);
  const plan=await prepareCleanup(selected,{category:"code_graph",mode:"all"});
  const result=await applyCleanup(selected,{planId:plan.id,approvalHash:plan.approvalHash,confirmed:true,recovery:"keep"});
  expect(existsSync(join(roots.dataDir,"graph/old"))).toBe(false);
  await restoreDataBackup(selected,result.recoveryId!);expect(readFileSync(join(roots.dataDir,"graph/old"),"utf8")).toBe("cache");
});
