import { afterEach, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { openBudgetStore, openDecisionStore } from "@mermaide/telemetry";
import { DecisionService } from "@mermaide/engine";
import { workspaceHash } from "../src/runfile.ts";

const cleanups: (() => void)[] = [];
afterEach(() => { cleanups.splice(0).reverse().forEach(cleanup => cleanup()); });

it("explicitly moves workspace history and accounting while keeping imported pending charges held and unknown", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "mermaide-data-map-"))); cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const source = { configDir: join(root, "source"), dataDir: join(root, "source", "data") }, target = { configDir: join(root, "target"), dataDir: join(root, "target", "data") };
  mkdirSync(source.dataDir, { recursive: true }); mkdirSync(target.dataDir, { recursive: true });
  const old = "a".repeat(32), workspace = join(root, "new-workspace"); mkdirSync(workspace); const next = workspaceHash(workspace);
  mkdirSync(join(source.dataDir, "workspaces", old), { recursive: true });
  const core = new Database(join(source.dataDir, "workspaces", old, "core.db")); core.exec("CREATE TABLE fixture(note TEXT); INSERT INTO fixture VALUES ('portable history')"); core.close();
  mkdirSync(join(source.dataDir, "tool-output", old), { recursive: true }); writeFileSync(join(source.dataDir, "tool-output", old, "fixture.json"), '{"version":1,"note":"preserved output"}');
  const path = join(source.dataDir, "telemetry.db"), budgets = openBudgetStore(path); cleanups.push(() => budgets.close());
  const limit = budgets.configure({ scope: "session", scopeRef: "session", workspaceHash: old, limitUsd: 1, timezone: "UTC" });
  budgets.db.prepare("INSERT INTO llm_call(id,ts_ms,workspace_hash,session_id,provider,model,cost_usd,cost_basis,cost_complete,usage_complete,source) VALUES ('known',?,?,'session','fake','fake/model',0.25,'catalog',1,1,'mermaide')").run(Date.now(), old);
  const pending = { id: "imported-pending", workspaceHash: old, sessionId: "session", specId: null, role: "backend", model: "fake/model", atMs: Date.now(), projectedUsd: 0.1, reservedUsd: 0.2 };
  expect(budgets.reserve(pending).admitted).toBe(true); budgets.dispatched(pending.id);
  const decisions = openDecisionStore(path, { workspaceHash: old }); cleanups.push(() => decisions.close());
  const service = new DecisionService({ settings: () => ({ mode: "shadow" }), redact: text => text, record: row => decisions.append(row), backend: () => ({ id: "builtin", identity: "portable-fixture", local: true, run: async () => ({ model: "fake/model", response: { answers: { role: { type: "choice", probabilities: { build: 0.9, plan: 0.1 } } } } }) }) });
  const decided = await service.decide({ point: "task_role", state: "Portable decision", questions: { role: { type: "choice", instructions: "Choose", criteria: { build: null, plan: null } } } }, { workspaceHash: old, sessionId: "session", turnId: "turn", messageId: "turn:1", localOnly: false, signal: new AbortController().signal, fallback: { role: "plan" }, eligible: { role: ["build", "plan"] } }); service.close();
  const home = join(root, "home"); mkdirSync(home);
  const run = (args: string[]) => spawnSync(process.execPath, [fileURLToPath(new URL("../src/main.ts", import.meta.url)), "data", ...args], { encoding: "utf8", timeout: 15000, env: { PATH: process.env.PATH ?? "", HOME: home, USERPROFILE: home, MERMAIDE_TEST: "1", MERMAIDE_KEYCHAIN: "memory" } });
  const archive = join(root, "workspace.mermaide-backup"), exported = run(["export", archive, "--data-dir", source.dataDir, "--config-dir", source.configDir, "--json"]); expect(exported.status, exported.stderr).toBe(0);
  const imported = run(["import", archive, "--data-dir", target.dataDir, "--config-dir", target.configDir, "--approve", JSON.parse(exported.stdout).manifestSha256, "--map-workspace", `${old}=${workspace}`, "--json"]); expect(imported.status, imported.stderr).toBe(0);
  expect(existsSync(join(target.dataDir, "workspaces", old, "core.db"))).toBe(false);
  const moved = new Database(join(target.dataDir, "workspaces", next, "core.db"), { readonly: true });
  try { expect(moved.prepare("SELECT note FROM fixture").get()).toEqual({ note: "portable history" }); } finally { moved.close(); }
  expect(readFileSync(join(target.dataDir, "tool-output", next, "fixture.json"), "utf8")).toContain("preserved output");
  const copied = openBudgetStore(join(target.dataDir, "telemetry.db")); cleanups.push(() => copied.close());
  expect(copied.list().find(item => item.id === limit.id)).toMatchObject({ workspaceHash: next, spentUsd: 0.25, reservedUsd: 0.2, unresolvedCalls: 1 });
  expect(copied.reserve({ ...pending, id: "new-attempt", workspaceHash: next, atMs: Date.now(), reservedUsd: 0.1 }).admitted).toBe(false);
  const charge = copied.db.prepare("SELECT state,owner_pid FROM budget_call WHERE id=?").get(pending.id); expect(charge).toEqual({ state: "unknown", owner_pid: null });
  const copiedDecisions = openDecisionStore(join(target.dataDir, "telemetry.db"), { workspaceHash: next }); cleanups.push(() => copiedDecisions.close());
  expect(copiedDecisions.get(decided.id!)?.workspaceHash).toBe(next);
  expect(budgets.db.prepare("SELECT workspace_hash,state FROM budget_call WHERE id=?").get(pending.id)).toEqual({ workspace_hash: old, state: "dispatched" });
}, 30000);
