import {createMonitorStore} from "@mermaide/storage";
import {MonitorDefinition} from "@mermaide/protocol";
import { randomBytes } from "node:crypto";
import { writeRetention } from "../../storage/src/lifecycle/settings.ts";
import { afterEach, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import Database from "better-sqlite3";
import { migrate, openDatabase, coreMigrations } from "@mermaide/storage";
import { openBudgetStore, openTelemetryStore } from "@mermaide/telemetry";
import { prepareCleanup, applyCleanup } from "../../storage/src/lifecycle/cleanup.ts";
import { restoreDataBackup } from "../../storage/src/lifecycle/restore.ts";
import { dataCleanupAdapter } from "../src/data-cleanup.ts";

const dirs: string[] = [], hash = "a".repeat(32), now = Date.now(), old = new Date(now - 400 * 86_400_000).toISOString();
afterEach(() => { for (const path of dirs.splice(0)) rmSync(path, { recursive: true, force: true }); });
function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "mermaide-clean-adapter-"))); dirs.push(root);
  const configDir = join(root, "config"), dataDir = join(configDir, "data"), corePath = join(dataDir, "workspaces", hash, "core.db");
  mkdirSync(join(dataDir, "workspaces", hash), { recursive: true }); const db = openDatabase(corePath); migrate(db, coreMigrations);
  const session = (id: string, { pinned = 0, parent = null as string | null, status = "completed", at = old } = {}) => db.prepare("INSERT INTO sessions(id,title,type,mode,status,created_at,updated_at,pinned,parent_session_id) VALUES (?,?,'chat','supervised',?,?,?,?,?)").run(id,id,status,at,at,pinned,parent);
  const turn = (id: string, session: string, state = "completed") => db.prepare("INSERT INTO turns(id,session_id,ordinal,state,prompt,request_fingerprint,created_at,updated_at) VALUES (?,?,1,?,'old prompt','fixture',?,?)").run(id,session,state,old,old);
  return { root, dataDir, configDir, corePath, db, session, turn };
}
it("purges only expired unprotected session families with FK integrity, FTS cleanup and exact undo", async () => {
  const f = fixture(); f.session("old-parent"); f.session("old-child", { parent: "old-parent" }); f.session("pinned", { pinned: 1 }); f.session("live", { status: "working" }); f.session("pending"); f.turn("pending-turn", "pending", "awaiting_user");
  f.turn("old-turn", "old-parent");
  f.db.prepare("INSERT INTO message_search(text,session_id,turn_id,role) VALUES ('needle','old-parent','old-turn','user')").run();
  f.db.prepare("INSERT INTO checkpoints(turn_id,session_id,tree,created_at) VALUES ('old-turn','old-parent',?,?)").run("a".repeat(40), old);
  f.db.close();
  const plan = await prepareCleanup(f, { category: "sessions", mode: "retention" }, { adapter: dataCleanupAdapter });
  expect(plan.candidates.map(x => x.id)).toEqual([`${hash}:old-child`, `${hash}:old-parent`]);
  expect(plan.protectedRecords).toBe(3);
  const receipt = await applyCleanup(f, { planId: plan.id, approvalHash: plan.approvalHash, confirmed: true, recovery: "keep", adapter: dataCleanupAdapter });
  const db = new Database(f.corePath, { readonly: true });
  try { expect(db.prepare("SELECT id FROM sessions ORDER BY id").all()).toEqual([{ id: "live" }, { id: "pending" }, { id: "pinned" }]); expect(db.pragma("foreign_key_check")).toEqual([]); expect(db.prepare("SELECT count(*) AS n FROM message_search WHERE message_search MATCH 'needle'").get()).toEqual({ n: 0 }); } finally { db.close(); }
  await restoreDataBackup(f, receipt.recoveryId!);
  const restored = new Database(f.corePath, { readonly: true }); try { expect(restored.prepare("SELECT count(*) AS n FROM sessions").get()).toEqual({ n: 5 }); expect(restored.prepare("SELECT count(*) AS n FROM checkpoints").get()).toEqual({ n: 1 }); } finally { restored.close(); }
});
it("expires bulky telemetry while preserving known/unknown history, receipts and every budget scope", async () => {
  const f = fixture(); f.db.close(); const path = join(f.dataDir, "telemetry.db"), budgets = openBudgetStore(path);
  for (const scope of ["session", "spec", "day", "month"] as const) budgets.configure({ scope, scopeRef: scope === "session" ? "session" : scope === "spec" ? "spec" : null, workspaceHash: scope === "session" || scope === "spec" ? hash : null, limitUsd: 1, timezone: "Asia/Manila" });
  const stamp = Date.now() - 60_000;
  const insert = budgets.db.prepare("INSERT INTO llm_call(id,ts_ms,workspace_hash,session_id,spec_id,provider,model,cost_usd,cost_basis,cost_complete,usage_complete,source,raw_usage,files_touched,provider_cost_usd) VALUES (?,?,?,'session','spec','fake','fake/model',?,'catalog',?,?,'mermaide',?, '[\"private.ts\"]',?)");
  insert.run("known", stamp, hash, 0.25, 1, 1, JSON.stringify({ large: "x".repeat(500_000) }), 0.3); insert.run("unknown", stamp, hash, 0.01, 0, 0, '{"unknown":true}', null);
  const attempt = { id: "pending", workspaceHash: hash, sessionId: "session", specId: "spec", role: "backend", model: "fake/model", atMs: now, projectedUsd: 0.1, reservedUsd: 0.2 };
  // The unknown usage already makes admission fail closed; the independent held receipt remains retained too.
  budgets.db.prepare("INSERT INTO budget_call(id,fingerprint,workspace_hash,session_id,spec_id,role,model,at_ms,reserved_units,state,overridden) VALUES ('held','fixture',?,'session','spec','backend','fake/model',?,200000000,'unknown',0)").run(hash, stamp);
  const status = budgets.list().map(({ id, period, ...x }) => x); expect(budgets.reserve(attempt).admitted).toBe(false); budgets.close();
  const telemetry = openTelemetryStore(path), before = telemetry.rollup({ group: "model" }); telemetry.close();
  const defaults = await prepareCleanup(f, { category: "telemetry", mode: "retention" }, { adapter: dataCleanupAdapter }); expect(defaults.candidates).toEqual([]);
  const plan = await prepareCleanup(f, { category: "telemetry", mode: "all" }, { adapter: dataCleanupAdapter }); expect(plan.candidates).toHaveLength(2);
  await applyCleanup(f, { planId: plan.id, approvalHash: plan.approvalHash, confirmed: true, recovery: "discard", adapter: dataCleanupAdapter });
  const afterTelemetry = openTelemetryStore(path); try { expect(afterTelemetry.rollup({ group: "model" })).toEqual(before); expect(afterTelemetry.call("known")?.raw_usage).toBeNull(); expect(afterTelemetry.call("unknown")?.cost_complete).toBe(0); } finally { afterTelemetry.close(); }
  const after = openBudgetStore(path); try { expect(after.list().map(({ id, period, ...x }) => x)).toEqual(status); expect(after.reserve({ ...attempt, id: "still-blocked" }).admitted).toBe(false); expect(after.db.prepare("SELECT state,reserved_units FROM budget_call WHERE id='held'").get()).toEqual({ state: "unknown", reserved_units: 200000000 }); } finally { after.close(); }
});
it("prunes old checkpoint trees while retaining pinned snapshots and an undoable shadow repository", async () => {
  const f = fixture(), gitdir = join(f.dataDir, "snapshot", hash), worktree = join(f.root, "workspace"); mkdirSync(worktree);
  const git = (args: string[]) => { const result = spawnSync("git", ["--git-dir", gitdir, "--work-tree", worktree, ...args], { encoding: "utf8" }); expect(result.status, result.stderr).toBe(0); return result.stdout.trim(); };
  mkdirSync(gitdir, { recursive: true }); git(["init", "--quiet"]);
  writeFileSync(join(worktree, "note.txt"), "old version"); git(["add", "--all"]); const oldTree = git(["write-tree"]);
  writeFileSync(join(worktree, "note.txt"), "pinned version"); git(["add", "--all"]); const pinnedTree = git(["write-tree"]);
  f.session("expired"); f.turn("expired-turn", "expired"); f.session("pin", { pinned: 1 }); f.turn("pin-turn", "pin");
  f.db.prepare("INSERT INTO checkpoints(turn_id,session_id,tree,created_at) VALUES (?,?,?,?)").run("expired-turn", "expired", oldTree, old);
  f.db.prepare("INSERT INTO checkpoints(turn_id,session_id,tree,created_at) VALUES (?,?,?,?)").run("pin-turn", "pin", pinnedTree, old); f.db.close();
  const plan = await prepareCleanup(f, { category: "snapshots", mode: "retention" }, { adapter: dataCleanupAdapter });
  expect(plan.candidates.map(x => x.id)).toEqual([`${hash}:expired-turn`]);
  const result = await applyCleanup(f, { planId: plan.id, approvalHash: plan.approvalHash, confirmed: true, recovery: "keep", adapter: dataCleanupAdapter });
  expect(git(["show", `${pinnedTree}:note.txt`])).toBe("pinned version"); expect(readFileSync(join(worktree, "note.txt"), "utf8")).toBe("pinned version");
  const db = new Database(f.corePath, { readonly: true }); try { expect(db.prepare("SELECT turn_id FROM checkpoints").all()).toEqual([{ turn_id: "pin-turn" }]); } finally { db.close(); }
  await restoreDataBackup(f, result.recoveryId!); expect(git(["show", `${oldTree}:note.txt`])).toBe("old version"); expect(existsSync(join(worktree, "note.txt"))).toBe(true);
});

it("uses actual snapshot allocation rather than counting shared compressed blobs repeatedly", async () => {
  const f = fixture(), gitdir = join(f.dataDir, "snapshot", hash), worktree = join(f.root, "workspace"); mkdirSync(worktree); mkdirSync(gitdir, { recursive: true });
  const git = (args: string[]) => { const result=spawnSync("git", ["--git-dir",gitdir,"--work-tree",worktree,...args],{encoding:"utf8"}); expect(result.status,result.stderr).toBe(0); return result.stdout.trim(); };
  git(["init","--quiet"]); writeFileSync(join(worktree,"same.txt"),"repeat".repeat(400000)); git(["add","--all"]); const tree=git(["write-tree"]);
  f.session("first");f.turn("first-turn","first");f.session("second");f.turn("second-turn","second");
  for(const [turn,session] of [["first-turn","first"],["second-turn","second"]])f.db.prepare("INSERT INTO checkpoints(turn_id,session_id,tree,created_at) VALUES (?,?,?,?)").run(turn,session,tree,old); f.db.close();
  writeRetention(f,{snapshots:{count:100,days:null,maxBytes:1024*1024}},0);
  const small = await prepareCleanup(f,{category:"snapshots",mode:"retention"},{adapter:dataCleanupAdapter}); expect(small.candidates).toEqual([]);
  writeFileSync(join(worktree,"unreferenced.bin"),randomBytes(2*1024*1024)); git(["hash-object","-w",join(worktree,"unreferenced.bin")]);
  const garbage = await prepareCleanup(f,{category:"snapshots",mode:"retention"},{adapter:dataCleanupAdapter}); expect(garbage.candidates.length).toBeGreaterThan(0);
  await applyCleanup(f,{planId:garbage.id,approvalHash:garbage.approvalHash,confirmed:true,recovery:"discard",adapter:dataCleanupAdapter});
  const db=new Database(f.corePath,{readonly:true});try{expect(db.prepare("SELECT count(*) AS n FROM checkpoints").get()).toEqual({n:2});}finally{db.close();}
  expect(readFileSync(join(worktree,"unreferenced.bin")).length).toBe(2*1024*1024);
});

it("cleans an orphan snapshot namespace independently after its session references are gone", async () => {
  const f=fixture();f.db.close();const directory=join(f.dataDir,"snapshot",hash);mkdirSync(directory,{recursive:true});const file=join(directory,"old-shadow-data");writeFileSync(file,"retained orphan");
  const plan=await prepareCleanup(f,{category:"snapshots",mode:"all"},{adapter:dataCleanupAdapter});expect(plan.candidates.map(x=>x.path)).toEqual(["snapshot/"+hash+"/old-shadow-data"]);
  const done=await applyCleanup(f,{planId:plan.id,approvalHash:plan.approvalHash,confirmed:true,recovery:"keep",adapter:dataCleanupAdapter});expect(existsSync(file)).toBe(false);
  await restoreDataBackup(f,done.recoveryId!);expect(readFileSync(file,"utf8")).toBe("retained orphan");
});

it("retains enabled monitor owners between occurrences and keeps disabled owners resumable",async()=>{
 const f=fixture(),id="ses_00000000000000000000000000";f.session(id);f.session("expired-unowned");
 const store=createMonitorStore(f.db),monitor=store.create(MonitorDefinition.parse({name:"Owner",schedule:{everySeconds:60},check:{kind:"file",path:"log"},condition:{kind:"exists",value:false},onTrigger:{kind:"notify"}}),id,0);
 f.db.close();
 const plan=await prepareCleanup(f,{category:"sessions",mode:"all"},{adapter:dataCleanupAdapter});expect(plan.candidates.map(item=>item.id)).toEqual([`${hash}:expired-unowned`]);
 const db=openDatabase(f.corePath);try{createMonitorStore(db).control(monitor.id,1,false,1);}finally{db.close();}
 const disabled=await prepareCleanup(f,{category:"sessions",mode:"all"},{adapter:dataCleanupAdapter});expect(disabled.candidates.map(item=>item.id)).toEqual([`${hash}:expired-unowned`]);
 const retired=openDatabase(f.corePath);try{createMonitorStore(retired).remove(monitor.id,2,2);}finally{retired.close();}
 const after=await prepareCleanup(f,{category:"sessions",mode:"all"},{adapter:dataCleanupAdapter});expect(after.candidates.map(item=>item.id)).toEqual([`${hash}:expired-unowned`,`${hash}:${id}`]);
});
