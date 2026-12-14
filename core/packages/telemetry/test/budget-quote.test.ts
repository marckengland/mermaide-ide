import { Catalog } from "@mermaide/catalog";
import type { ModelRequest } from "@mermaide/engine";
import { SessionId, TurnId } from "@mermaide/protocol";
import { expect, it } from "vitest";
import { quoteBudgetCall } from "../src/budget-quote.ts";

const request: ModelRequest = { sessionId: SessionId.parse("ses_00000000000000000000000001"), turnId: TurnId.parse("trn_00000000000000000000000001"), step: 1, messages: [{ role: "user", content: [{ type: "text", text: "hello" }] }], tools: [] };
const catalog = new Catalog({ bundled: { version: 1, providers: { fake: { sdk: "openai-compatible" }, local: { sdk: "ollama", local: true } }, models: {
  "fake/priced": { contextWindow: 1000, maxOutput: 100, price: { input: 1, output: 2, cacheRead: 0.1, cacheWrite5m: 3, cacheWrite1h: 4, reasoning: 5 } },
  "fake/cliff": { contextWindow: 1000, maxOutput: 100, price: { input: 1, output: 2 }, cliffs: [{ aboveInputTokens: 500, scope: "request", inputMultiplier: 2, outputMultiplier: 3 }], schedule: [{ from: "00:00", to: "23:59", tz: "UTC", multiplier: 0.5 }] },
  "fake/unpriced": { contextWindow: 1000, maxOutput: 100 },
  "fake/unbounded": { price: { input: 1, output: 2 } },
  "local/free": {},
} } });
const quote = (model: string, outputs: readonly (number | null)[] = []) => quoteBudgetCall({ catalog, model, request, outputs, at: new Date("2026-11-03T04:00:00Z") });

it("separates the p90 output projection from the conservative admission bound", () => {
  const result = quote("fake/priced", [1, 10, 20, 30, 40, 50, 60, 70, 80, 100]);
  expect(result.expectedOutputTokens).toBe(80);
  expect(result.maxOutputTokens).toBe(100);
  expect(result.reservedUsd).toBe(0.0045);
  expect(result.projectedUsd).toBeGreaterThan(0);
  expect(result.projectedUsd!).toBeLessThan(result.reservedUsd!);
});

it("uses current schedules for estimates and the undiscounted cliff bound for admission", () => {
  const result = quote("fake/cliff");
  expect(result.reservedUsd).toBe(0.0026);
  expect(result.projectedUsd!).toBeLessThan(result.reservedUsd!);
});

it("keeps missing prices/windows unknown while preserving free local execution", () => {
  expect(quote("fake/unpriced").reservedUsd).toBeNull();
  expect(quote("fake/unbounded").reservedUsd).toBeNull();
  expect(quote("local/free")).toMatchObject({ projectedUsd: 0, reservedUsd: 0 });
});

it("uses only the last 50 role calls and falls back conservatively for missing output", () => {
  expect(quote("fake/priced", [100, ...Array<number>(50).fill(10)]).expectedOutputTokens).toBe(10);
  expect(quote("fake/priced", [10, null]).expectedOutputTokens).toBe(100);
  expect(quote("fake/priced", [1000]).expectedOutputTokens).toBe(100);
});
