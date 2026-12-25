import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { Catalog } from "@mermaide/catalog";
import { PolicyEngine, localGitInfo, reviewerSettings } from "@mermaide/policy";
import { openBudgetStore } from "@mermaide/telemetry";
import { SessionId, TurnId } from "@mermaide/protocol";
import { BudgetAdmissionController } from "../src/budget-admission.ts";
import { readRunConfig, snapshotRunConfig } from "../src/run/config.ts";
import { invocationLayers, invocationBudget } from "../src/run/runtime.ts";
import { verifyWindowsPrivatePath } from "../../storage/src/windows-privacy.ts";
import { grantWindowsReadToEveryone, revokeWindowsReadFromEveryone } from "../../storage/test/support/windows-acl.ts";

const closes: (() => void)[] = [];
afterEach(() => { for (const close of closes.splice(0).reverse()) close(); });
function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "ci-runtime-"))); closes.push(() => rmSync(root, { recursive: true, force: true }));
  const policy = join(root, "ci.yaml"); writeFileSync(policy, 'version: 1\ndefaults:\n  write: allow\n  network: deny\nreviewer:\n  enabled: true\n');
  const config = snapshotRunConfig(policy, 0.002);
  const store = openBudgetStore(join(root, "telemetry.db")); closes.push(() => store.close());
  return { root, policy, config, store };
}
it("freezes a validated policy and rejects missing, oversized and linked snapshots", () => {
  const h = fixture(), snapshot = join(h.root, "run.json");
  writeFileSync(snapshot, JSON.stringify(h.config), { mode: 0o600 });
  writeFileSync(h.policy, "invalid: yaml");
  expect(readRunConfig(snapshot).policy.defaults?.write).toBe("allow");
  if (process.platform === "win32") {
    expect(() => verifyWindowsPrivatePath(snapshot, false)).not.toThrow();
    grantWindowsReadToEveryone(snapshot);
    try { expect(() => readRunConfig(snapshot)).toThrow(/private|ACL/); }
    finally { revokeWindowsReadFromEveryone(snapshot); }
    expect(readRunConfig(snapshot).policy.defaults?.write).toBe("allow");
  }
  expect(() => snapshotRunConfig(h.policy, 1)).toThrow(/policy/i);
  expect(() => snapshotRunConfig(join(h.root, "missing"), 1)).toThrow(/policy/i);
  writeFileSync(join(h.root, "large"), "x".repeat(262145)); expect(() => readRunConfig(join(h.root, "large"))).toThrow();
  symlinkSync(snapshot, join(h.root, "link")); expect(() => readRunConfig(join(h.root, "link"))).toThrow();
});
it("retains the CI policy and hard floors after configuration reload", async () => {
  const h = fixture(); mkdirSync(join(h.root, "workspace"));
  const policy = await PolicyEngine.create({ workspace: join(h.root, "workspace"), userConfigDir: join(h.root, "config"), git: localGitInfo({ git: "git" }), layers: invocationLayers([], h.config) });
  expect(policy.evaluate({ kind: "write", target: "src/main.ts" }).decision).toBe("allow");
  expect(policy.evaluate({ kind: "write", target: ".mermaide/permissions.yaml" }).decision).not.toBe("allow");
  policy.setLayers(invocationLayers([{ source: "workspace", file: null, config: { version: 1, defaults: { network: "allow" } } }], h.config));
  expect(policy.evaluate({ kind: "network", target: "example.test" }).decision).toBe("deny");
  expect(reviewerSettings(policy.policy).enabled).toBe(false);
});
it("caps distinct task and auxiliary sessions without changing their ancestry and retains unknown charges", async () => {
  const h = fixture(), budget = invocationBudget(h.store, "workspace", h.config);
  const shared = h.store.configure({ scope: "day", timezone: "UTC", limitUsd: 10 });
  const catalog = new Catalog({ bundled: { version: 1, providers: { fake: { sdk: "openai-compatible" } }, models: { "fake/model": { contextWindow: 1000, maxOutput: 100, price: { input: 1, output: 2 } } } } });
  const controller = new BudgetAdmissionController({ store: h.store, catalog: () => catalog, additionalLimits: [budget.id], context: () => ({ workspaceHash: "workspace", specId: null, role: "cheap" }), pause: async () => ({ option: "stop" }) });
  const request = { sessionId: SessionId.parse("ses_00000000000000000000000001"), turnId: TurnId.parse("trn_00000000000000000000000001"), step: 1, messages: [], tools: [] };
  const lease = await controller.admit({ model: "fake/model", request, signal: new AbortController().signal }); expect(lease).toBeDefined();
  await expect(controller.admit({ model: "fake/model", request: { ...request, step: -1, sessionId: SessionId.parse("ses_00000000000000000000000002") }, signal: new AbortController().signal })).rejects.toThrow(/budget/i);
  lease!.dispatched(); lease!.close();
  expect(h.store.list().find(limit => limit.id === budget.id)).toMatchObject({ unresolvedCalls: 1, spentUsd: 0 });
  budget.close(); budget.close();
  expect(h.store.list().find(limit => limit.id === budget.id)).toMatchObject({ enabled: false, unresolvedCalls: 1 });
  expect(h.store.list().find(limit => limit.id === shared.id)).toMatchObject({ enabled: true, limitUsd: 10 });
  expect(h.store.applicable({ workspaceHash: "workspace", sessionId: request.sessionId, specId: null }).map(limit => limit.id)).toEqual([shared.id]);
});
it("fails closed for a missing, disabled or foreign additional limit", () => {
  const h = fixture(), budget = invocationBudget(h.store, "workspace", h.config);
  const call = { id: "call", workspaceHash: "other", sessionId: "session", specId: null, role: "cheap", model: "fake/model", atMs: Date.now(), projectedUsd: 0, reservedUsd: 0 };
  expect(() => h.store.reserve(call, undefined, [budget.id])).toThrow();
  expect(() => h.store.reserve({ ...call, workspaceHash: "workspace" }, undefined, ["missing"])).toThrow();
});
