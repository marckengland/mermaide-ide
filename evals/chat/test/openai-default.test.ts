import path from "node:path";
import { expect, it } from "vitest";
import { readLayer, effectivePrice } from "@mermaide/catalog";
import { costFor } from "@mermaide/telemetry";
import { DEFAULT_CHAT_MODEL } from "../run.ts";

const layer = readLayer(path.resolve(import.meta.dirname, "../../../catalog/models/openai.yaml"))!;
it("ships the requested GPT-6.1 Sol default with documented context, rates and capabilities", () => {
  expect(DEFAULT_CHAT_MODEL).toBe("openai/gpt-6.1-sol");
  expect(layer.providers?.openai?.sdk).toBe("openai");
  expect(layer.models?.[DEFAULT_CHAT_MODEL]).toMatchObject({ contextWindow: 1050000, maxOutput: 128000, price: { input: 2, output: 10, cacheRead: 0.1, cacheWrite5m: 2.5 }, capabilities: { tools: true, vision: true, reasoning: ["low", "medium", "high", "xhigh", "max"] }, source: "https://developers.openai.com/api/docs/models/gpt-6.1-sol" });
});
it("applies the documented long-context cliff and retains unknown cache-write charges", () => {
  const model = layer.models?.["openai/gpt-6.1-sol"];
  expect(model).toBeDefined();
  const at = new Date("2026-11-16T00:00:00Z");
  expect(effectivePrice(model!, { inputTokens: 272000, at })?.rates.input).toBe(2);
  expect(effectivePrice(model!, { inputTokens: 272001, at })?.rates).toMatchObject({ input: 4, output: 15, cacheRead: 0.2, cacheWrite5m: 5 });
  const cost = costFor({ model: model!, local: false, at, tokens: { input: 1000, output: 100, cacheRead: 0, cacheWrite: null, cacheWrite5m: null, cacheWrite1h: null, reasoning: 0 } });
  expect(cost.complete).toBe(false); expect(cost.usd).toBeCloseTo(0.001);
});
