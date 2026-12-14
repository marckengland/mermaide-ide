import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Catalog } from "@mermaide/catalog";
import { Egress } from "@mermaide/egress";
import { Keychain } from "@mermaide/keychain";
import { SessionId, TurnId } from "@mermaide/protocol";
import { afterEach, expect, it } from "vitest";
import { memoryBackend } from "../../keychain/test/support/memory.ts";
import { ProviderFactory } from "../src/factory.ts";

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });
const text = '{"answers":{"q0":{"selected":"0","probabilities":{"0":0.95,"1":0.05}}}}';
const prefix = '{"answers":{"q0":{"selected":"';
const tokens = [
  { token: prefix, logprob: 0, top_logprobs: [] },
  { token: "0", logprob: Math.log(0.8), top_logprobs: [{ token: "0", logprob: Math.log(0.8) }, { token: "1", logprob: Math.log(0.2) }] },
  { token: text.slice(prefix.length + 1), logprob: 0, top_logprobs: [] },
];
async function setup(sdk: "openai" | "openai-compatible") {
  const dir = mkdtempSync(join(tmpdir(), "mermaide-decision-output-")); cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const bodies: Record<string, unknown>[] = [];
  const server = createServer(async (req, res) => {
    let body = ""; for await (const chunk of req) body += String(chunk);
    bodies.push(JSON.parse(body) as Record<string, unknown>);
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    const emit = (data: unknown) => res.write("data: " + JSON.stringify(data) + "\n\n");
    if (sdk === "openai") {
      emit({ type: "response.created", response: { id: "resp_1", created_at: 1, model: "fixture", service_tier: null } });
      emit({ type: "response.output_item.added", output_index: 0, item: { type: "message", id: "msg_1" } });
      for (const token of tokens) emit({ type: "response.output_text.delta", item_id: "msg_1", output_index: 0, content_index: 0, delta: token.token, logprobs: [token] });
      emit({ type: "response.output_item.done", output_index: 0, item: { type: "message", id: "msg_1" } });
      emit({ type: "response.completed", response: { id: "resp_1", incomplete_details: null, usage: { input_tokens: 10, input_tokens_details: { cached_tokens: 0 }, output_tokens: 3, output_tokens_details: { reasoning_tokens: 0 } }, service_tier: null } });
    } else {
      for (const token of tokens) emit({ id: "c", object: "chat.completion.chunk", created: 1, model: "fixture", choices: [{ index: 0, delta: { content: token.token }, finish_reason: null, logprobs: { content: [token] } }] });
      emit({ id: "c", object: "chat.completion.chunk", created: 1, model: "fixture", choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 3, total_tokens: 13, prompt_tokens_details: { cached_tokens: 0 } } });
      res.write("data: [DONE]\n\n");
    }
    res.end();
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())));
  const address = server.address(); if (!address || typeof address === "string") throw new Error("Missing fixture port");
  const egress = new Egress({ auditLog: join(dir, "egress.jsonl") }); cleanups.push(() => egress.close());
  const catalog = new Catalog({ bundled: { version: 1, providers: { fixture: { sdk, local: true, api: `http://127.0.0.1:${address.port}/v1`, env: ["MERMAIDE_DECISION_FIXTURE_KEY"] } }, models: { "fixture/model": { maxOutput: 256, contextWindow: 4096 } } } });
  let admissions = 0, finishes = 0, closes = 0;
  const factory = new ProviderFactory({ catalog, keychain: new Keychain({ backend: memoryBackend() }), egress, env: { MERMAIDE_DECISION_FIXTURE_KEY: "isolated-fixture-value" },
    admit: async () => { admissions++; return { maxOutputTokens: 128, dispatched: () => {}, finish: () => { finishes++; }, close: () => { closes++; } }; },
  });
  const result = await factory.client("fixture/model"); if (!result.ok) throw new Error(result.error.message);
  const request = { sessionId: SessionId.parse("ses_00000000000000000000000001"), turnId: TurnId.parse("trn_00000000000000000000000001"), step: -10, tools: [], messages: [{ role: "user" as const, content: [{ type: "text" as const, text: "Return JSON" }] }],
    maxOutputTokens: 64, logprobs: true, responseSchema: { type: "object", properties: { answers: { type: "object" } }, required: ["answers"], additionalProperties: false },
  };
  return { client: result.value, request, bodies, counts: () => ({ admissions, finishes, closes }) };
}

it.each(["openai", "openai-compatible"] as const)("carries structured output, bounded tokens, and complete streamed log-probabilities through the real %s SDK", async sdk => {
  const h = await setup(sdk), events = [];
  for await (const event of h.client.stream(h.request, new AbortController().signal)) events.push(event);
  const body = h.bodies[0]!;
  expect(sdk === "openai" ? body.max_output_tokens : body.max_tokens).toBe(64);
  expect(sdk === "openai" ? body.top_logprobs : body.top_logprobs).toBe(20);
  if (sdk === "openai") expect(body.text).toMatchObject({ format: { type: "json_schema" } });
  else expect(body.response_format).toEqual({ type: "json_object" });
  expect(events.find(event => event.type === "finish")).toMatchObject({ logprobs: [
    { token: prefix, alternatives: [] },
    { token: "0", alternatives: [{ token: "0", logprob: Math.log(0.8) }, { token: "1", logprob: Math.log(0.2) }] },
    { token: text.slice(prefix.length + 1), alternatives: [] },
  ] });
  expect(h.counts()).toEqual({ admissions: 1, finishes: 1, closes: 1 });
});

it("rejects an invalid output bound before admission or network dispatch", async () => {
  const h = await setup("openai-compatible");
  const collect = async () => { for await (const _ of h.client.stream({ ...h.request, maxOutputTokens: 0 }, new AbortController().signal)) { /* consume */ } };
  await expect(collect()).rejects.toThrow(/output/i);
  expect(h.bodies).toHaveLength(0);
  expect(h.counts().admissions).toBe(0);
});
