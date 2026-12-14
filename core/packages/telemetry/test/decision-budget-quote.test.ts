import { Catalog } from "@mermaide/catalog";
import { estimateRequestTokens } from "@mermaide/engine";
import { SessionId, TurnId } from "@mermaide/protocol";
import { expect, it } from "vitest";
import { quoteBudgetCall } from "../src/budget-quote.ts";

it("includes structured-output instructions in the input forecast", () => {
  const request = { sessionId: SessionId.parse("ses_00000000000000000000000001"), turnId: TurnId.parse("trn_00000000000000000000000001"), step: -10, messages: [], tools: [] };
  expect(estimateRequestTokens({ ...request, responseSchema: { type: "object", description: "Schema guidance ".repeat(200), properties: {} } })).toBeGreaterThan(estimateRequestTokens(request));
});

it("reserves against the smaller enforced decision output cap", () => {
  const catalog = new Catalog({ bundled: { version: 1, providers: { fixture: {} }, models: { "fixture/model": { contextWindow: 1000, maxOutput: 500, price: { input: 1, output: 2 } } } } });
  const result = quoteBudgetCall({ catalog, model: "fixture/model", request: { sessionId: SessionId.parse("ses_00000000000000000000000001"), turnId: TurnId.parse("trn_00000000000000000000000001"), step: -10, messages: [], tools: [], maxOutputTokens: 10 }, outputs: [], at: new Date("2026-11-03T04:00:00Z") });
  expect(result).toMatchObject({ maxOutputTokens: 10, expectedOutputTokens: 10 });
  expect(result.reservedUsd).toBeCloseTo(0.00102, 12);
});
