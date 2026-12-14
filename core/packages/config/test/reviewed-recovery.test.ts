import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it } from "vitest";
import { SafetyGate, recoverReviewedConfigTransaction } from "../src/index.ts";

const dirs: string[] = [];
afterEach(() => dirs.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true })));
function interrupted(at: "write" | "guard" = "write") {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), "config-crash-"))); dirs.push(dir);
  const workspace = path.join(dir, "workspace"), home = path.join(dir, "home"), dataDir = path.join(dir, "private"), mermaideRoot = path.join(workspace, ".mermaide"), targetRoot = path.join(mermaideRoot, "skills/reviewed");
  mkdirSync(targetRoot, { recursive: true }); mkdirSync(home);
  const main = path.join(targetRoot, "SKILL.md"), lock = path.join(mermaideRoot, "lock.json");
  writeFileSync(main, "Original approved input\n"); writeFileSync(lock, '{"version":1,"items":[]}\n');
  const options = { workspace, home, userConfigDir: path.join(home, ".mermaide"), dataDir, workspaceTrusted: true };
  const script = path.join(dir, "interrupt.mjs");
  writeFileSync(script, `import {SafetyGate,ReviewedConfigTransactions,writeAtomic} from ${JSON.stringify(new URL("../src/index.ts", import.meta.url).href)};
const gate=new SafetyGate(${JSON.stringify(options)});
import fs from "node:fs"; import {syncBuiltinESMExports} from "node:module";
if (${JSON.stringify(at)} === "guard") { const mkdir=fs.mkdirSync; fs.mkdirSync=(file,...args)=>{ const result=mkdir(file,...args); if(String(file).endsWith(".reviewed-write-lock"))process.exit(23); return result; }; syncBuiltinESMExports(); }
const tx=new ReviewedConfigTransactions({gate,mermaideRoot:${JSON.stringify(mermaideRoot)},write:(file,bytes)=>{writeAtomic(file,bytes);process.exit(23)}});
const plan=await tx.prepare({operation:"install",id:"skill:reviewed",kind:"skill",scope:"workspace",targetRoot:${JSON.stringify(targetRoot)},replaceManual:true,source:{kind:"folder",location:"/reviewed",ref:null,revision:"r1",sha256:"${"a".repeat(64)}"},files:{"SKILL.md":"New reviewed input\\n"},activation:{mode:"manual",patterns:[],reason:null},sourceIdentity:"r1"});
await tx.apply({planId:plan.planId,approvalHash:plan.approvalHash,currentSourceIdentity:"r1",reviewed:true});`);
  const child = spawnSync(process.execPath, [script], { encoding: "utf8", cwd: fileURLToPath(new URL("../../../../..", import.meta.url)) });
  expect(child.status, child.stderr).toBe(23);
  return { ...options, gate: new SafetyGate(options), targetRoot, main, lock, mermaideRoot };
}

it("recovers a real interrupted writer before admission and releases only its owned stale guard", () => {
  const h = interrupted();
  expect(readFileSync(h.main, "utf8")).toBe("New reviewed input\n");
  expect(h.gate.canMutate()).toBe(false);
  expect(existsSync(path.join(h.mermaideRoot, ".reviewed-write-lock"))).toBe(true);
  recoverReviewedConfigTransaction(h.gate);
  expect(readFileSync(h.main, "utf8")).toBe("Original approved input\n");
  expect(readFileSync(h.lock, "utf8")).toBe('{"version":1,"items":[]}\n');
  expect(h.gate.canMutate()).toBe(true);
  expect(existsSync(path.join(h.mermaideRoot, ".reviewed-write-lock"))).toBe(false);
  expect(existsSync(path.join(h.dataDir, "pending-transaction.json"))).toBe(false);
});

it("quarantines conflicting external edits instead of overwriting them during recovery", () => {
  const h = interrupted(), newer = '{"version":2,"items":[]}\n'; writeFileSync(h.lock, newer);
  expect(() => recoverReviewedConfigTransaction(h.gate)).toThrow(/external|conflict/i);
  expect(readFileSync(h.lock, "utf8")).toBe(newer);
  expect(h.gate.canMutate()).toBe(false);
  expect(existsSync(path.join(h.dataDir, "pending-transaction.json"))).toBe(true);
});

it("cleans a dead-owned guard after a crash before the pending checkpoint exists", () => {
  const h = interrupted("guard");
  expect(existsSync(path.join(h.dataDir, "pending-transaction.json"))).toBe(false);
  expect(existsSync(path.join(h.mermaideRoot, ".reviewed-write-lock"))).toBe(true);
  expect(readFileSync(h.main, "utf8")).toBe("Original approved input\n");
  recoverReviewedConfigTransaction(h.gate);
  expect(existsSync(path.join(h.mermaideRoot, ".reviewed-write-lock"))).toBe(false);
  expect(readFileSync(h.main, "utf8")).toBe("Original approved input\n");
});
