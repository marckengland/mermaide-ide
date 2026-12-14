import { expect, it } from "vitest";
import { researchTools } from "../src/research.ts";
import { context } from "./support.ts";

it("checks Brave's character and word limits before dispatch and uses its documented query parameters", async () => {
  let requests = 0;
  const tools = researchTools({ settings: () => ({ version: 1, search: { provider: "brave", apiKey: "$env:BRAVE_KEY" }, rendering: { enabled: false } }),
    networkDecision: () => "ask", redact: text => text, record: () => {}, secret: async () => "test-key",
    fetch: async url => { requests++; expect([...new URL(url).searchParams.keys()].sort()).toEqual(["count", "q"]); return Response.json({ web: { results: [] } }); },
  });
  for (const query of ["x".repeat(601), Array.from({ length: 76 }, () => "word").join(" ")]) expect((await tools[1]!.run({ query }, context())).isError).toBe(true);
  expect(requests).toBe(0);
  expect((await tools[1]!.run({ query: "x".repeat(600) }, context())).isError).not.toBe(true); expect(requests).toBe(1);
});
it("bounds SearXNG results locally even when its valid response contains more than100 entries", async () => {
  const sources: string[] = [];
  const tools = researchTools({ settings: () => ({ version: 1, search: { provider: "searxng", endpoint: "http://127.0.0.1:8888/search" }, rendering: { enabled: false } }),
    networkDecision: () => "ask", redact: text => text, secret: async () => { throw new Error("SearXNG needs no key"); }, record: (_context, source) => { sources.push(source.url); },
    fetch: async url => { expect([...new URL(url).searchParams.keys()].sort()).toEqual(["format", "q"]); return Response.json({ results: Array.from({ length: 200 }, (_, index) => ({ title: "Guide" + index, url: "https://example.test/" + index, content: "Snippet" })) }); },
  });
  const reply = await tools[1]!.run({ query: "guide", limit: 2 }, context()); expect(reply.isError).not.toBe(true); expect(JSON.parse(reply.output).results).toHaveLength(2); expect(sources).toEqual(["https://example.test/0", "https://example.test/1"]);
});
