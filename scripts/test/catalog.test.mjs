import assert from "node:assert/strict";
import { test } from "node:test";
import { cliffProblems, mergeCatalog } from "../catalog-build.mjs";
import { convertModel, isChatModel, mergeImport } from "../catalog-import.mjs";

test("models.dev entries convert to our schema, cliffs included, and training is never guessed", () => {
  const entry = convertModel(
    {
      name: "Big",
      limit: { context: 1_000_000, output: 64_000 },
      cost: { input: 2, output: 8, cache_read: 0.2, cache_write: 2.5, reasoning: 8, context_over_200k: { input: 4, output: 16 }, tiers: [{ input: 3, output: 12, tier: { type: "context", size: 32_000 } }] },
      tool_call: true,
      modalities: { input: ["text", "image"], output: ["text"] },
      reasoning_options: [{ type: "effort", values: ["low", "high", "bogus"] }],
      status: "beta",
      release_date: "2026-09-01",
    },
    { source: "models.dev@2026-09-26", anthropicStyleCache: true },
  );
  assert.deepEqual(entry, {
    displayName: "Big",
    contextWindow: 1_000_000,
    maxOutput: 64_000,
    price: { input: 2, output: 8, cacheRead: 0.2, cacheWrite5m: 2.5 },
    cliffs: [
      { aboveInputTokens: 32_000, scope: "request", input: 3, output: 12 },
      { aboveInputTokens: 200_000, scope: "request", input: 4, output: 16 },
    ],
    capabilities: { tools: true, vision: true, reasoning: ["low", "high"] },
    status: "preview",
    released: "2026-09-01",
    training: { status: "unknown" },
    source: "models.dev@2026-09-26",
  });
  assert.equal(convertModel({ cost: { input: 1, output: 1, cache_write: 2 } }, { source: "s", anthropicStyleCache: false }).price.cacheWrite5m, undefined);
});

test("only chat models are imported", () => {
  assert.equal(isChatModel("gpt-5.6", { modalities: { output: ["text"] } }), true);
  for (const id of ["text-embedding-3-small", "gpt-image-2", "gpt-realtime-2.1", "whisper-1"]) assert.equal(isChatModel(id, {}), false, id);
  assert.equal(isChatModel("x", { modalities: { output: ["text", "audio"] } }), false);
});

test("re-importing keeps hand edits but refreshes prices, and deprecates vanished models", () => {
  const merged = mergeImport(
    { "a/x": { displayName: "Hand-written name", price: { input: 1, output: 1 }, training: { status: "allowed" } }, "a/gone": { price: { input: 1, output: 1 } } },
    { "a/x": { displayName: "Upstream name", price: { input: 2, output: 2 }, training: { status: "unknown" }, source: "models.dev@today" } },
  );
  assert.deepEqual(merged["a/x"], { displayName: "Hand-written name", price: { input: 2, output: 2 }, training: { status: "allowed" }, source: "models.dev@today" });
  assert.equal(merged["a/gone"].status, "deprecated");
});

test("the catalog build refuses duplicates, missing providers, and schema errors", () => {
  const ok = mergeCatalog([{ name: "a.yaml", data: { version: 1, providers: { a: { name: "A" } }, models: { "a/x": { price: { input: 1, output: 2 } } } } }]);
  assert.deepEqual(ok.problems, []);
  assert.deepEqual(Object.keys(ok.catalog.models), ["a/x"]);
  const bad = mergeCatalog([
    { name: "a.yaml", data: { version: 1, providers: { a: { name: "A" } }, models: { "a/x": { price: { input: 1, output: 2 } } } } },
    { name: "b.yaml", data: { version: 1, models: { "a/x": { price: { input: 1, output: 2 } }, "b/y": {} } } },
    { name: "c.yaml", data: { version: 1, models: { "c/z": { price: { input: -1, output: 2 } } } } },
  ]);
  assert.equal(bad.problems.length, 3);
  assert.match(bad.problems.join("\n"), /a\/x is already defined/);
  assert.match(bad.problems.join("\n"), /no provider entry for b/);
  assert.match(bad.problems.join("\n"), /c\.yaml/);
});

test("price cliffs may only raise rates, from the base price up through every higher cliff", () => {
  const price = { input: 2, output: 8, cacheRead: 0.2 };
  assert.deepEqual(cliffProblems({ price }), []);
  assert.deepEqual(cliffProblems({ price, cliffs: [{ aboveInputTokens: 128_000, scope: "request", input: 4, output: 16 }, { aboveInputTokens: 32_000, scope: "request", inputMultiplier: 1.5 }] }), []);
  assert.deepEqual(cliffProblems({ price, cliffs: [{ aboveInputTokens: 200_000, scope: "request", input: 1 }] }), [
    "the cliff above 200000 tokens lowers the input rate (2 in the base price, 1 above it)",
    "the cliff above 200000 tokens lowers the cacheRead rate (0.2 in the base price, 0.1 above it)",
  ]);
  assert.deepEqual(cliffProblems({ price, cliffs: [{ aboveInputTokens: 32_000, scope: "request", input: 5 }, { aboveInputTokens: 64_000, scope: "request", input: 4 }] }), [
    "the cliff above 64000 tokens lowers the input rate (5 in the cliff above 32000 tokens, 4 above it)",
    "the cliff above 64000 tokens lowers the cacheRead rate (0.5 in the cliff above 32000 tokens, 0.4 above it)",
  ]);
  assert.deepEqual(cliffProblems({ cliffs: [{ aboveInputTokens: 1, scope: "request", input: 1 }] }), ["has price cliffs but no base price"]);
  const built = mergeCatalog([{ name: "a.yaml", data: { version: 1, providers: { a: { name: "A" } }, models: { "a/x": { price, cliffs: [{ aboveInputTokens: 10, scope: "request", output: 1 }] } } } }]);
  assert.deepEqual(built.problems, ["a.yaml: model a/x the cliff above 10 tokens lowers the output rate (8 in the base price, 1 above it)"]);
});
