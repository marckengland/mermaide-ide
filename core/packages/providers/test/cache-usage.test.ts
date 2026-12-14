import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { crc32 } from "node:zlib";
import path from "node:path";
import { Catalog } from "@mermaide/catalog";
import { Egress } from "@mermaide/egress";
import { Keychain } from "@mermaide/keychain";
import { SessionId, TurnId } from "@mermaide/protocol";
import { MockAgent } from "undici";
import { afterEach, describe, expect, it } from "vitest";
import { memoryBackend } from "../../keychain/test/support/memory.ts";
import { costFor, priceCall } from "../../telemetry/src/index.ts";
import { ProviderFactory, type UsageRecord } from "../src/index.ts";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function bedrockFrame(eventType: string, payload: unknown): Buffer {
  const header = (name: string, value: string) => {
    const key = Buffer.from(name);
    const bytes = Buffer.from(value);
    const length = Buffer.alloc(2);
    length.writeUInt16BE(bytes.length);
    return Buffer.concat([Buffer.from([key.length]), key, Buffer.from([7]), length, bytes]);
  };
  const headers = Buffer.concat([header(":event-type", eventType), header(":content-type", "application/json"), header(":message-type", "event")]);
  const body = Buffer.from(JSON.stringify(payload));
  const prelude = Buffer.alloc(8);
  prelude.writeUInt32BE(16 + headers.length + body.length);
  prelude.writeUInt32BE(headers.length, 4);
  const preludeCrc = Buffer.alloc(4);
  preludeCrc.writeUInt32BE(crc32(prelude));
  const message = Buffer.concat([prelude, preludeCrc, headers, body]);
  const messageCrc = Buffer.alloc(4);
  messageCrc.writeUInt32BE(crc32(message));
  return Buffer.concat([message, messageCrc]);
}

async function replay(name: string, sdk: "openai-compatible" | "openai" | "google" | "anthropic" | "ollama" | "amazon-bedrock" | "azure", cache: "missing" | "zero", local = false) {
  const original = name === "bedrock" ? { path: "/model/m/converse-stream", body: "" } : JSON.parse(readFileSync(new URL(`./fixtures/usage/${name}.json`, import.meta.url), "utf8")) as { path: string; body: string };
  const body = original.body.split("\n").map((line) => {
    if (!line.startsWith("data: {") || !line.includes('"usage')) return line;
    const part = JSON.parse(line.slice(6)) as { usage?: Record<string, unknown>; usageMetadata?: Record<string, unknown>; response?: { usage?: Record<string, unknown> }; message?: { usage?: Record<string, unknown> } };
    const usage = part.usage ?? part.usageMetadata ?? part.response?.usage ?? part.message?.usage;
    if (!usage) return line;
    if ("prompt_tokens" in usage) {
      if (cache === "missing") delete usage.prompt_tokens_details;
      else usage.prompt_tokens_details = { cached_tokens: 0 };
    }
    if ("input_tokens" in usage) {
      if (cache === "missing") {
        delete usage.input_tokens_details;
        delete usage.cache_read_input_tokens;
        delete usage.cache_creation_input_tokens;
        delete usage.cache_creation;
      } else usage.input_tokens_details = { cached_tokens: 0 };
    }
    if ("promptTokenCount" in usage) {
      if (cache === "missing") delete usage.cachedContentTokenCount;
      else usage.cachedContentTokenCount = 0;
    }
    return `data: ${JSON.stringify(part)}`;
  }).join("\n");
  const agent = new MockAgent();
  agent.disableNetConnect();
  const origin = "https://provider.test";
  const wireBody = sdk === "amazon-bedrock" ? Buffer.concat([
    bedrockFrame("messageStart", { role: "assistant" }),
    bedrockFrame("contentBlockDelta", { contentBlockIndex: 0, delta: { text: "ok" } }),
    bedrockFrame("contentBlockStop", { contentBlockIndex: 0 }),
    bedrockFrame("messageStop", { stopReason: "end_turn" }),
    bedrockFrame("metadata", { usage: { inputTokens: 1000, outputTokens: 50, totalTokens: 1050, ...(cache === "zero" ? { cacheReadInputTokens: 0, cacheWriteInputTokens: 0 } : {}) } }),
  ]) : body;
  const pathname = sdk === "azure" ? "/openai/responses" : original.path.split("?")[0];
  agent.get(origin).intercept({ path: (url) => url.split("?")[0] === pathname, method: "POST" }).reply(200, wireBody, { headers: { "content-type": sdk === "amazon-bedrock" ? "application/vnd.amazon.eventstream" : "text/event-stream" } });
  const root = mkdtempSync(path.join(tmpdir(), "mermaide-cache-usage-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const egress = new Egress({ auditLog: path.join(root, "egress.jsonl"), dispatcher: agent });
  cleanups.push(() => egress.close());
  const api = sdk === "amazon-bedrock" ? origin : `${origin}/${sdk === "google" ? "v1beta" : sdk === "azure" ? "openai" : "v1"}`;
  const catalog = new Catalog({ bundled: { version: 1, providers: { p: { sdk, api, local, env: ["P_KEY"] } }, models: { "p/m": local ? {} : { price: { input: 10, output: 20, cacheRead: 1, ...(sdk === "amazon-bedrock" ? { cacheWrite5m: 12.5 } : {}) } } } } });
  const records: UsageRecord[] = [];
  const factory = new ProviderFactory({ catalog, keychain: new Keychain({ backend: memoryBackend() }), egress, env: { P_KEY: "test", AWS_REGION: "us-east-1", AWS_BEARER_TOKEN_BEDROCK: "test" }, onUsage: (usage) => records.push(usage) });
  const client = await factory.client("p/m");
  if (!client.ok) throw new Error(client.error.message);
  for await (const _event of client.value.stream({ sessionId: SessionId.parse("ses_00000000000000000000000001"), turnId: TurnId.parse("trn_00000000000000000000000001"), step: 1, messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }], tools: [] }, new AbortController().signal)) { /* drain */ }
  agent.assertNoPendingInterceptors();
  expect(records).toHaveLength(1);
  const usage = records[0]!;
  return { usage, call: priceCall({ catalog, usage, workspaceHash: null }) };
}

describe("cache usage provenance through provider SDKs and pricing", () => {
  for (const testCase of [
    { name: "openai-chat", sdk: "openai-compatible", input: 1000, output: 50 },
    { name: "openai-responses", sdk: "openai", input: 2000, output: 300 },
    { name: "gemini", sdk: "google", input: 5000, output: 50 },
    { name: "anthropic", sdk: "anthropic", input: 25, output: 60 },
    { name: "bedrock", sdk: "amazon-bedrock", input: 1000, output: 50 },
    { name: "openai-responses", sdk: "azure", input: 2000, output: 300 },
  ] as const) {
    it(`keeps missing ${testCase.sdk} cache reads unknown and its paid cost incomplete`, async () => {
      const { usage, call } = await replay(testCase.name, testCase.sdk, "missing");
      expect(usage).toMatchObject({ input: testCase.input, output: testCase.output, cacheRead: null });
      if (testCase.sdk === "anthropic" || testCase.sdk === "amazon-bedrock") expect(usage.cacheWrite).toBeNull();
      expect(call.cost.complete).toBe(false);
      expect(call.cost.items.find((item) => item.kind === "cacheRead")).toMatchObject({ tokens: null, usd: null });
      expect(call.cost.usd).toBeCloseTo((testCase.output * 20) / 1e6, 12);
    });
  }

  it("keeps an explicit zero distinguishable from missing optional cache detail", async () => {
    const { usage, call } = await replay("openai-chat", "openai-compatible", "zero");
    expect(usage.cacheRead).toBe(0);
    expect(call.cost).toMatchObject({ complete: true, usd: 0.011 });
  });



  it("preserves explicit zero Bedrock cache counters as known usage", async () => {
    const { usage, call } = await replay("bedrock", "amazon-bedrock", "zero");
    expect(usage).toMatchObject({ input: 1000, output: 50, cacheRead: 0, cacheWrite: 0 });
    expect(call.cost).toMatchObject({ complete: true, usd: 0.011 });
  });

  it("retains local totals and exactly zero local cost without optional cache detail", async () => {
    const { usage, call } = await replay("ollama", "ollama", "missing", true);
    expect(usage).toMatchObject({ input: 42, output: 7, cacheRead: null, incomplete: false });
    expect(call.cost).toMatchObject({ basis: "local", complete: true, usd: 0 });
    expect(costFor({ model: undefined, local: true, tokens: usage, at: new Date(usage.at) })).toMatchObject({ complete: true, usd: 0 });
  });
});
