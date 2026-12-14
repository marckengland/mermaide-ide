import { expect, it } from "vitest";
import { Redactor } from "@mermaide/policy";
import { researchSourceUrl } from "@mermaide/protocol";
import { pageMarkdown, researchBytes, researchTools } from "../src/research.ts";
import { context } from "./support.ts";

it("keeps HTTPS port443 approval separate from HTTP port80", async () => {
  const requests: string[] = [];
  const tools = researchTools({ settings: () => undefined, networkDecision: () => "ask", redact: text => text, secret: async () => "unused", record: () => {}, fetch: async url => {
    requests.push(url); return requests.length === 1 ? new Response(null, { status: 302, headers: { location: "http://example.test/private" } }) : new Response("private data", { headers: { "content-type": "text/plain" } });
  } });
  expect(tools[0]!.permissions?.({ url: "https://example.test/page" })).toEqual([{ kind: "network", target: "example.test:443" }]);
  expect((await tools[0]!.run({ url: "https://example.test/page" }, context())).isError).toBe(true); expect(requests).toEqual(["https://example.test/page"]);
});
it("redacts decoded URL path/query secrets in metadata and model-facing output", async () => {
  const redactor = new Redactor({ entropy: false }); redactor.remember("fixture", "private+canary"); const redact = (text: string) => redactor.redact(text).text;
  const url = "https://example.test/private%2Bcanary?download=private%2Bcanary&keep=yes";
  const safe = researchSourceUrl(url, redact); expect(safe).not.toMatch(/private|canary|download=/); expect(safe).toContain("keep=yes");
  const sources: string[] = [], tools = researchTools({ settings: () => undefined, networkDecision: () => "ask", redact, secret: async () => "unused", record: (_owner, source) => { sources.push(source.url); }, fetch: async () => new Response("Public content", { headers: { "content-type": "text/plain" } }) });
  const result = await tools[0]!.run({ url }, context()); expect(result.isError).not.toBe(true); expect(result.output).not.toMatch(/private|canary/); expect(sources).toEqual([safe]);
});
it("retains visible fractional-opacity paragraphs and labels text/Markdown truncation", () => {
  const text = `<article><h1>Guide</h1><p>${"Readable article content. ".repeat(30)}</p><p style="opacity:0.5">visible-canary</p><p style="opacity:0">hidden-canary</p></article>`;
  const converted = pageMarkdown(text, "https://example.test/", "text/html"); expect(converted.markdown).toContain("visible-canary"); expect(converted.markdown).not.toContain("hidden-canary");
  for (const type of ["text/plain", "text/markdown"]) expect(pageMarkdown("x".repeat(48_001), "https://example.test/", type).markdown).toContain("[Page truncated at the research limit.]");
});
it("enforces a shared resource byte budget while reading and cancels the stream", async () => {
  let cancelled = false, consumed = 0;
  const response = new Response(new ReadableStream<Uint8Array>({ start(controller) { controller.enqueue(new Uint8Array(4)); controller.enqueue(new Uint8Array(4)); }, cancel() { cancelled = true; } }));
  await expect(researchBytes(response, new AbortController().signal, 100, bytes => { consumed += bytes; if (consumed > 5) throw new Error("Shared resource budget exceeded"); })).rejects.toThrow(/budget/);
  expect(cancelled).toBe(true); expect(consumed).toBe(8);
});
