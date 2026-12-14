import { expect, it } from "vitest";
import type { ResearchSettings } from "@mermaide/protocol";
import { researchTools, type ResearchPorts } from "../src/research.ts";
import { context } from "./support.ts";

function setup(settings: ResearchSettings, fetch: ResearchPorts["fetch"]) {
  const sources: string[] = [];
  const tools = researchTools({ settings: () => settings, fetch, networkDecision: () => "ask", secret: async () => "test-key", redact: text => text, record: (_context, value) => { sources.push(value.url); } });
  return { tools, sources };
}
it("sends Exa keys only in headers and SearXNG searches without credentials", async () => {
  const exa = setup({ version: 1, search: { provider: "exa", apiKey: "$env:EXA_KEY" }, rendering: { enabled: false } }, async (url, request) => {
    expect(url).toBe("https://api.exa.ai/search"); expect(request.method).toBe("POST"); expect(new Headers(request.headers).get("x-api-key")).toBe("test-key"); expect(JSON.parse(request.body!)).toEqual({ query: "guide", numResults: 2, type: "auto" });
    return Response.json({ results: [{ title: "Guide", url: "https://example.test", text: "Result" }] });
  });
  expect((await exa.tools[1]!.run({ query: "guide", limit: 2 }, context())).isError).not.toBe(true);
  const searx = setup({ version: 1, search: { provider: "searxng", endpoint: "http://127.0.0.1:8888/search" }, rendering: { enabled: false } }, async (url, request) => {
    expect(new URL(url).searchParams.get("format")).toBe("json"); expect(new URL(url).searchParams.get("q")).toBe("guide"); expect(Object.keys(request.headers ?? {})).toEqual(["accept"]);
    return Response.json({ results: [{ title: "Guide", url: "https://example.test", content: "Result" }] });
  });
  expect((await searx.tools[1]!.run({ query: "guide" }, context())).isError).not.toBe(true);
});
it("refuses all search redirects and records no result from them", async () => {
  let requests = 0;
  const h = setup({ version: 1, search: { provider: "brave", apiKey: "$env:BRAVE_KEY" }, rendering: { enabled: false } }, async () => { requests++; return new Response(null, { status: 307, headers: { location: "https://api.search.brave.com/other" } }); });
  expect((await h.tools[1]!.run({ query: "guide" }, context())).isError).toBe(true); expect(requests).toBe(1); expect(h.sources).toEqual([]);
});
it("cancels a response if reviewed configuration is revoked while waiting for headers", async () => {
  let current: ResearchSettings | undefined = { version: 1, search: { provider: "searxng", endpoint: "https://example.test/search" }, rendering: { enabled: false } }, cancelled = false;
  const tools = researchTools({ settings: () => current, networkDecision: () => "ask", secret: async () => "unused", redact: text => text, record: () => { throw new Error("No source may be recorded"); }, fetch: async () => {
    current = undefined; return new Response(new ReadableStream({ cancel() { cancelled = true; } }), { headers: { "content-type": "text/plain" } });
  } });
  expect((await tools[0]!.run({ url: "https://example.test/page" }, context())).isError).toBe(true); expect(cancelled).toBe(true);
});
it("records both admitted redirect and final page URLs when returning fetched content", async () => {
  let count = 0;
  const h = setup({ version: 1, search: { provider: "disabled" }, rendering: { enabled: false } }, async () => count++ === 0 ? new Response(null, { status: 302, headers: { location: "/guide" } }) : new Response("Readable guide", { headers: { "content-type": "text/plain" } }));
  expect((await h.tools[0]!.run({ url: "https://example.test/start" }, context())).isError).not.toBe(true);
  expect(h.sources).toEqual(["https://example.test/start", "https://example.test/guide"]);
});
