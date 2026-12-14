import { afterEach, expect, it } from "vitest";
import { pageMarkdown, researchTools } from "../src/research.ts";
import { context } from "./support.ts";

afterEach(() => {});
const article = `<html><head><title>Local research</title><style>.invisible { display: none }</style></head><body><article><h1>Local research</h1><p>${"A useful article about local source conversion. ".repeat(20)}</p><p hidden>hidden-canary</p><p aria-hidden="true">aria-canary</p><p class="invisible">css-canary</p><script>script-canary</script><p><a href="/guide">Guide</a></p></article></body></html>`;

it("extracts readable Markdown locally, strips hidden content, and resolves links", () => {
  const result = pageMarkdown(article, "https://example.test/article", "text/html");
  expect(result.title).toBe("Local research");
  expect(result.markdown).toContain("useful article");
  expect(result.markdown).toContain("[Guide](https://example.test/guide)");
  expect(result.markdown).not.toMatch(/hidden-canary|aria-canary|css-canary|script-canary|<script/);
});

function fixture(responses: Response[]) {
  const requests: { url: string; init: { headers?: ConstructorParameters<typeof Headers>[0]; body?: string } }[] = [], sources: unknown[] = [];
  const tools = researchTools({
    settings: () => ({ version: 1 as const, search: { provider: "brave" as const, apiKey: "$env:RESEARCH_KEY" }, rendering: { enabled: false } }),
    fetch: async (url, init) => { requests.push({ url, init }); const response = responses.shift(); if (!response) throw new Error("Unexpected network request"); return response; },
    networkDecision: () => "ask", secret: async () => "private-key-canary", redact: text => text.replaceAll("private-key-canary", "[redacted]"),
    record: (_context, source) => { sources.push(source); },
  });
  return { tools, requests, sources };
}

it("declares exact host/port permissions, converts a page, and records host-owned sources", async () => {
  const h = fixture([new Response(article, { headers: { "content-type": "text/html" } })]);
  expect(h.tools[0]!.permissions?.({ url: "https://example.test:8443/article" })).toEqual([{ kind: "network", target: "example.test:8443" }]);
  const result = await h.tools[0]!.run({ url: "https://example.test/article" }, context());
  expect(result.isError).not.toBe(true); expect(result.output).toContain("https://example.test/article");
  expect(h.sources).toEqual([{ url: "https://example.test/article", title: "Local research", kind: "page" }]);
  expect(h.requests).toHaveLength(1);
});

it("does not follow a redirect to another host without an explicit allow rule", async () => {
  const h = fixture([new Response(null, { status: 302, headers: { location: "http://127.0.0.1:9000/private" } })]);
  const result = await h.tools[0]!.run({ url: "https://example.test/article" }, context());
  expect(result.isError).toBe(true); expect(result.output).toMatch(/host|permission/i); expect(h.requests).toHaveLength(1); expect(h.sources).toEqual([]);
});

it("searches with a referenced key in headers only and returns bounded source links", async () => {
  const h = fixture([Response.json({ web: { results: [{ title: "Guide", url: "https://example.test/guide", description: "Local result" }] } })]);
  const result = await h.tools[1]!.run({ query: "local guide" }, context());
  expect(result.isError).not.toBe(true); expect(result.output).toContain("https://example.test/guide");
  expect(result.output).not.toContain("private-key-canary"); expect(h.requests[0]!.url).not.toContain("private-key-canary");
  expect(new Headers(h.requests[0]!.init.headers).get("x-subscription-token")).toBe("private-key-canary");
  expect(h.sources).toEqual([{ url: "https://example.test/guide", title: "Guide", kind: "search" }]);
});

it("rejects credential URLs, binary pages, oversized responses, and unconfigured rendering", async () => {
  for (const url of ["file:///etc/passwd", "https://user:pass@example.test/", "data:text/html,unsafe"]) {
    const h = fixture([]); expect((await h.tools[0]!.run({ url }, context())).isError).toBe(true); expect(h.requests).toHaveLength(0);
  }
  const binary = fixture([new Response("binary", { headers: { "content-type": "image/png" } })]);
  expect((await binary.tools[0]!.run({ url: "https://example.test" }, context())).isError).toBe(true);
  const huge = fixture([new Response("x".repeat(2_097_153), { headers: { "content-type": "text/plain" } })]);
  expect((await huge.tools[0]!.run({ url: "https://example.test" }, context())).isError).toBe(true);
  const render = fixture([]); expect((await render.tools[0]!.run({ url: "https://example.test", render: true }, context())).isError).toBe(true); expect(render.requests).toHaveLength(0);
});
