import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Catalog } from "@mermaide/catalog";
import type { ModelRequest } from "@mermaide/engine";
import { SessionId, TurnId } from "@mermaide/protocol";
import type { UsageRecord } from "@mermaide/providers";
import { openBudgetStore } from "@mermaide/telemetry";
import { afterEach, expect, it, vi } from "vitest";
import { BudgetAdmissionController, type BudgetDecision } from "../src/budget-admission.ts";

const cleanups: (() => void)[] = [];
afterEach(() => { for (const close of cleanups.splice(0).reverse()) close(); });
const now = Date.UTC(2026, 10, 3, 4);
const request: ModelRequest = { sessionId: SessionId.parse("ses_00000000000000000000000001"), turnId: TurnId.parse("trn_00000000000000000000000001"), step: 1, messages: [{ role: "user", content: [{ type: "text", text: "hello" }] }], tools: [] };
const catalog = () => new Catalog({ bundled: { version: 1, providers: { fake: { sdk: "openai-compatible" } }, models: { "fake/model": { contextWindow: 1000, maxOutput: 100, price: { input: 1, output: 2 } } } } });
function fixture(pause: (signal: AbortSignal) => Promise<BudgetDecision>) {
  const dir = mkdtempSync(join(tmpdir(), "mermaide-budget-admission-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const store = openBudgetStore(join(dir, "telemetry.db"), { clock: () => now });
  cleanups.push(() => store.close());
  const warning = vi.fn();
  const controller = new BudgetAdmissionController({ store, catalog, clock: () => now, context: () => ({ workspaceHash: "workspace", specId: null, role: "backend" }), pause: (_context, signal) => pause(signal), warning });
  return { store, controller, warning };
}
const input = () => ({ model: "fake/model", request, signal: new AbortController().signal });

it("preserves ordinary provider behavior when no limit applies", async () => {
  const pause = vi.fn(async (): Promise<BudgetDecision> => ({ option: "stop" }));
  const { controller } = fixture(pause);
  expect(await controller.admit(input())).toBeUndefined();
  expect(pause).not.toHaveBeenCalled();
});

it("pauses an unaffordable call and stops without reserving when denied", async () => {
  const pause = vi.fn(async (): Promise<BudgetDecision> => ({ option: "stop" }));
  const { store, controller } = fixture(pause);
  store.configure({ scope: "day", timezone: "UTC", limitUsd: 0.001 });
  await expect(controller.admit(input())).rejects.toThrow(/budget/i);
  expect(pause).toHaveBeenCalledTimes(1);
  expect(store.list()[0]?.reservedUsd).toBe(0);
});

it("allows one bound call while leaving the limit unchanged", async () => {
  const { store, controller } = fixture(async () => ({ option: "allow_once" }));
  store.configure({ scope: "day", timezone: "UTC", limitUsd: 0.001 });
  const lease = await controller.admit(input());
  expect(lease?.maxOutputTokens).toBe(100);
  expect(store.list()[0]).toMatchObject({ limitUsd: 0.001, reservedUsd: 0.0012 });
  lease!.close();
  expect(store.list()[0]?.reservedUsd).toBe(0);
});

it("writes an explicit raised limit before admitting the waiting request", async () => {
  const { store, controller } = fixture(async () => ({ option: "raise", limitUsd: 0.01 }));
  store.configure({ scope: "day", timezone: "UTC", limitUsd: 0.001 });
  const lease = await controller.admit(input());
  expect(store.list()[0]).toMatchObject({ limitUsd: 0.01, revision: 2, reservedUsd: 0.0012 });
  lease!.close();
});

it("cancels before sending and retains uncertain dispatched usage", async () => {
  const { store, controller } = fixture(async () => ({ option: "stop" }));
  store.configure({ scope: "day", timezone: "UTC", limitUsd: 1 });
  const first = await controller.admit(input());
  first!.close();
  expect(store.list()[0]?.reservedUsd).toBe(0);
  const sent = await controller.admit(input());
  sent!.dispatched();
  sent!.close();
  expect(store.list()[0]).toMatchObject({ reservedUsd: 0.0012, unresolvedCalls: 1 });
});

it("settles provider counts truthfully without inventing missing usage", async () => {
  const { store, controller } = fixture(async () => ({ option: "stop" }));
  store.configure({ scope: "day", timezone: "UTC", limitUsd: 1 });
  const lease = await controller.admit(input());
  lease!.dispatched();
  const record: UsageRecord = { model: "fake/model", provider: "fake", sessionId: request.sessionId, turnId: request.turnId, step: 1, at: new Date(now).toISOString(), input: 10, output: 2, cacheRead: 0, cacheWrite: 0, cacheWrite5m: 0, cacheWrite1h: 0, reasoning: 0, incomplete: false, latencyMs: 1, providerCostUsd: null, finishReason: "stop", raw: null };
  lease!.finish(record, null);
  lease!.close();
  expect(store.list()[0]).toMatchObject({ spentUsd: 0.000014, reservedUsd: 0, unresolvedCalls: 0 });
});

it("does not reuse an allow-once answer after catalog prices change", async () => {
  let pauses = 0;
  const { store } = fixture(async () => ({ option: "stop" }));
  let current = catalog();
  const controller = new BudgetAdmissionController({ store, clock: () => now, catalog: () => current, context: () => ({ workspaceHash: "workspace", role: "backend", specId: null }), pause: async () => {
    pauses++;
    if (pauses > 1) return { option: "stop" };
    current = new Catalog({ bundled: { version: 1, providers: { fake: { sdk: "openai-compatible" } }, models: { "fake/model": { contextWindow: 1000, maxOutput: 100, price: { input: 10, output: 20 } } } } });
    return { option: "allow_once" };
  } });
  store.configure({ scope: "day", timezone: "UTC", limitUsd: 0.001 });
  await expect(controller.admit(input())).rejects.toThrow(/budget/i);
  expect(pauses).toBe(2);
  expect(store.list()[0]?.reservedUsd).toBe(0);
});
