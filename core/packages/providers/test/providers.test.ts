// Provider contract tests (task 2.4): each wire protocol is served by a local server speaking
// that provider's real streaming format, so the real AI SDK providers, our adapter, and Egress
// all run. Nothing leaves the machine.
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Catalog, type CatalogLayer } from "@mermaide/catalog";
import { Egress } from "@mermaide/egress";
import { ProviderFailure, type ModelEvent, type ModelRequest, type ToolSpec } from "@mermaide/engine";
import { Keychain } from "@mermaide/keychain";
import { SessionId, TurnId, type HistoryMessage } from "@mermaide/protocol";
import { afterEach, describe, expect, it } from "vitest";
import { memoryBackend } from "../../keychain/test/support/memory.ts";
import { crc32 } from "node:zlib";
import { azureUrl, CacheTtlPolicy, classifyProviderError, FallbackModelClient, parseToolArguments, ProviderDirectory, ProviderFactory, retryAfterMs, ThinkFilter, toPrompt, type FallbackDecision, type HostRule, type UsageRecord } from "../src/index.ts";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

interface Captured {
  readonly url: string;
  readonly headers: IncomingMessage["headers"];
  readonly body: Record<string, unknown>;
}

type Reply = (req: Captured, res: ServerResponse) => void;

async function wire(replies: Reply[]) {
  const seen: Captured[] = [];
  const server: Server = createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk: Buffer) => (raw += chunk.toString()));
    req.on("end", () => {
      const captured = { url: req.url ?? "", headers: req.headers, body: raw ? (JSON.parse(raw) as Record<string, unknown>) : {} };
      seen.push(captured);
      const reply = replies.shift();
      if (reply) reply(captured, res);
      else res.writeHead(500).end("no reply scripted");
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const address = server.address();
  return { base: `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`, seen };
}

/** A string is sent as-is, `{ event?, data }` as a named event, and any other object as the data. */
const sse = (events: readonly unknown[]): Reply => (_req, res) => {
  res.writeHead(200, { "content-type": "text/event-stream" });
  for (const event of events) {
    if (typeof event === "string") res.write(`data: ${event}\n\n`);
    else if (typeof event === "object" && event !== null && "data" in event && Object.keys(event).every((key) => key === "data" || key === "event")) {
      const named = event as { event?: string; data: unknown };
      res.write(`${named.event ? `event: ${named.event}\n` : ""}data: ${JSON.stringify(named.data)}\n\n`);
    } else res.write(`data: ${JSON.stringify(event)}\n\n`);
  }
  res.end();
};
const status = (code: number, body: unknown, headers: Record<string, string> = {}): Reply => (_req, res) => {
  res.writeHead(code, { "content-type": "application/json", ...headers }).end(JSON.stringify(body));
};

function setup(providers: CatalogLayer["providers"], models: CatalogLayer["models"], keys: Record<string, string> = {}, extra: { readonly env?: NodeJS.ProcessEnv; readonly hostRules?: readonly HostRule[]; readonly clock?: () => number } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "mermaide-providers-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const egress = new Egress({ auditLog: join(dir, "egress.jsonl") });
  cleanups.push(() => egress.close());
  const backend = memoryBackend();
  for (const [name, value] of Object.entries(keys)) backend.entries.set(name, value);
  const finishes: UsageRecord[] = [];
  const catalog = new Catalog({ bundled: { version: 1, providers, models } });
  const keychain = new Keychain({ backend });
  const env = extra.env ?? {};
  const factory = new ProviderFactory({ catalog, keychain, egress, env, onUsage: (record) => finishes.push(record), clock: extra.clock ?? (() => Date.parse("2026-09-26T12:00:00Z")), ...(extra.hostRules ? { hostRules: extra.hostRules } : {}) });
  return { factory, finishes, auditLog: join(dir, "egress.jsonl"), directory: new ProviderDirectory({ catalog, keychain, egress, env }) };
}

const tools: ToolSpec[] = [{ name: "read_file", description: "Read a file", inputSchema: { $schema: "http://json-schema.org/draft-07/schema#", type: "object", properties: { path: { type: "string" } }, required: ["path"] } }];
const history: HistoryMessage[] = [
  { role: "user", content: [{ type: "text", text: "Read a.txt" }] },
  { role: "assistant", content: [{ type: "tool-call", callId: "c1", name: "read_file", args: { path: "a.txt" } }] },
  { role: "user", content: [{ type: "tool-result", callId: "c1", output: "hello", isError: false }] },
];
const request = (messages: HistoryMessage[] = history): ModelRequest => ({
  sessionId: SessionId.parse("ses_00000000000000000000000001"),
  turnId: TurnId.parse("trn_00000000000000000000000001"),
  step: 1,
  system: "You are a coding agent.",
  messages,
  tools,
});

async function collect(client: { stream(r: ModelRequest, s: AbortSignal): AsyncIterable<ModelEvent> }, req = request()): Promise<ModelEvent[]> {
  const events: ModelEvent[] = [];
  for await (const event of client.stream(req, new AbortController().signal)) if (event.type !== "keepalive") events.push(event);
  return events;
}

async function failure(client: { stream(r: ModelRequest, s: AbortSignal): AsyncIterable<ModelEvent> }): Promise<ProviderFailure> {
  try {
    await collect(client);
  } catch (error) {
    if (error instanceof ProviderFailure) return error;
    throw error;
  }
  throw new Error("expected a ProviderFailure");
}

async function clientFor(factory: ProviderFactory, id: string) {
  const result = await factory.client(id);
  if (!result.ok) throw new Error(result.error.message);
  return result.value;
}

describe("OpenAI-compatible Chat Completions (DeepSeek, Kimi, GLM, Qwen, xAI, Groq, Ollama, LM Studio)", () => {
  const chunk = (delta: unknown, finish: string | null = null) => ({ id: "c", object: "chat.completion.chunk", created: 1, model: "m", choices: [{ index: 0, delta, finish_reason: finish }] });

  it("streams text and tool calls, asks for usage, sends history in Chat format, and routes through Egress", async () => {
    const server = await wire([
      sse([
        chunk({ role: "assistant", content: "Let me " }),
        chunk({ content: "check." }),
        chunk({ tool_calls: [{ index: 0, id: "call_9", type: "function", function: { name: "read_file", arguments: '{"pa' } }] }),
        chunk({ tool_calls: [{ index: 0, function: { arguments: 'th": "b.txt",}' } }] }),
        chunk({}, "tool_calls"),
        { data: { id: "c", object: "chat.completion.chunk", created: 1, model: "m", choices: [], usage: { prompt_tokens: 120, completion_tokens: 30, total_tokens: 150, prompt_tokens_details: { cached_tokens: 100 } } } },
        "[DONE]",
      ]),
    ]);
    const { factory, finishes, auditLog } = setup({ deepseek: { name: "DeepSeek", sdk: "openai-compatible", api: `${server.base}/v1`, env: ["DEEPSEEK_API_KEY"] } }, { "deepseek/deepseek-v4-pro": { maxOutput: 8000 } }, { "provider:deepseek": "sk-deepseek" });
    const events = await collect(await clientFor(factory, "deepseek/deepseek-v4-pro"));
    expect(events).toEqual([
      { type: "text-delta", text: "Let me " },
      { type: "text-delta", text: "check." },
      // The trailing comma is repaired.
      { type: "tool-call", callId: "call_9", name: "read_file", args: { path: "b.txt" } },
      { type: "finish", reason: "tool-calls" },
    ]);
    const sent = server.seen[0];
    expect(sent?.url).toBe("/v1/chat/completions");
    expect(sent?.headers.authorization).toBe("Bearer sk-deepseek");
    expect(sent?.body).toMatchObject({ model: "deepseek-v4-pro", stream: true, stream_options: { include_usage: true }, max_tokens: 8000 });
    // Without explicit breakpoints, the system prompt's turn tail is appended to it: one system message, same prefix (task 4.3).
    expect(toPrompt("stable", [], { systemTurn: "turn" })).toEqual([{ role: "system", content: "stable\n\nturn" }]);
    expect(sent?.body.messages).toEqual([
      { role: "system", content: "You are a coding agent." },
      { role: "user", content: "Read a.txt" },
      // DeepSeek's reasoning_content is echoed on assistant messages (quirks.ts).
      { role: "assistant", content: null, reasoning_content: "", tool_calls: [{ id: "c1", type: "function", function: { name: "read_file", arguments: '{"path":"a.txt"}' } }] },
      { role: "tool", tool_call_id: "c1", content: "hello" },
    ]);
    // $schema is stripped from tool schemas.
    expect(JSON.stringify(sent?.body.tools)).not.toContain("$schema");
    expect(finishes[0]).toMatchObject({ model: "deepseek/deepseek-v4-pro", provider: "deepseek", sessionId: "ses_00000000000000000000000001", step: 1, input: 20, cacheRead: 100, output: 30, incomplete: false });
    const audit = readFileSync(auditLog, "utf8");
    expect(audit).toContain('"purpose":"model:deepseek"');
    expect(audit).toContain('"sessionId":"ses_00000000000000000000000001"');
    expect(audit).not.toContain("sk-deepseek");
  });

  it("splits <think> reasoning across chunks out of the answer from local models, with no key needed", async () => {
    const server = await wire([sse([chunk({ content: "<thi" }), chunk({ content: "nk>planning…</th" }), chunk({ content: "ink>Answer" }), chunk({}, "stop"), "[DONE]"])]);
    const { factory } = setup({ ollama: { name: "Ollama", sdk: "ollama", api: `${server.base}/v1`, local: true } }, { "ollama/qwen3": {} });
    expect(await collect(await clientFor(factory, "ollama/qwen3"))).toEqual([
      { type: "reasoning-delta", text: "planning…" },
      { type: "text-delta", text: "Answer" },
      { type: "finish", reason: "stop" },
    ]);
    expect(server.seen[0]?.headers.authorization).toBeUndefined();
  });

  it("reports a missing key before any request", async () => {
    const { factory } = setup({ deepseek: { sdk: "openai-compatible", api: "http://127.0.0.1:9/v1", env: ["DEEPSEEK_API_KEY"] } }, { "deepseek/x": {} });
    expect(await factory.client("deepseek/x")).toMatchObject({ ok: false, error: { kind: "no_credentials", message: expect.stringContaining("provider:deepseek or DEEPSEEK_API_KEY") } });
    expect(await factory.client("nope/x")).toMatchObject({ ok: false, error: { kind: "unknown_model" } });
  });

  it("an empty answer is a retryable failure, and max-tokens maps to the ladder's reason", async () => {
    const server = await wire([sse([chunk({}, "stop"), "[DONE]"]), sse([chunk({ content: "cut o" }), chunk({}, "length"), "[DONE]"])]);
    const { factory } = setup({ zai: { sdk: "openai-compatible", api: `${server.base}/v1` } }, { "zai/glm": {} }, { "provider:zai": "k" });
    const client = await clientFor(factory, "zai/glm");
    expect((await failure(client)).detail).toMatchObject({ class: "server", retryable: true, message: "The provider returned an empty response" });
    expect(await collect(client)).toEqual([{ type: "text-delta", text: "cut o" }, { type: "finish", reason: "max-tokens" }]);
  });
});

describe("OpenAI Responses API", () => {
  it("streams text and function calls from Responses events", async () => {
    const server = await wire([
      sse([
        { event: "response.created", data: { type: "response.created", response: { id: "resp_1", created_at: 1, model: "gpt-5.6", service_tier: null } } },
        { event: "response.output_item.added", data: { type: "response.output_item.added", output_index: 0, item: { type: "message", id: "msg_1" } } },
        { event: "response.output_text.delta", data: { type: "response.output_text.delta", item_id: "msg_1", output_index: 0, content_index: 0, delta: "On it." } },
        { event: "response.output_item.done", data: { type: "response.output_item.done", output_index: 0, item: { type: "message", id: "msg_1" } } },
        { event: "response.output_item.added", data: { type: "response.output_item.added", output_index: 1, item: { type: "function_call", id: "fc_1", call_id: "call_1", name: "read_file", arguments: "" } } },
        { event: "response.function_call_arguments.delta", data: { type: "response.function_call_arguments.delta", item_id: "fc_1", output_index: 1, delta: '{"path":"c.txt"}' } },
        { event: "response.output_item.done", data: { type: "response.output_item.done", output_index: 1, item: { type: "function_call", id: "fc_1", call_id: "call_1", name: "read_file", arguments: '{"path":"c.txt"}', status: "completed" } } },
        { event: "response.completed", data: { type: "response.completed", response: { id: "resp_1", incomplete_details: null, usage: { input_tokens: 50, input_tokens_details: { cached_tokens: 10 }, output_tokens: 20, output_tokens_details: { reasoning_tokens: 5 } }, service_tier: null } } },
      ]),
    ]);
    const { factory, finishes } = setup({ openai: { sdk: "openai", api: `${server.base}/v1` } }, { "openai/gpt-5.6": {} }, { "provider:openai": "sk-openai" });
    const events = await collect(await clientFor(factory, "openai/gpt-5.6"));
    expect(events).toEqual([
      { type: "text-delta", text: "On it." },
      { type: "tool-call", callId: "call_1", name: "read_file", args: { path: "c.txt" } },
      { type: "finish", reason: "tool-calls" },
    ]);
    expect(server.seen[0]?.url).toBe("/v1/responses");
    expect(server.seen[0]?.body).toMatchObject({ model: "gpt-5.6", stream: true });
    expect(finishes[0]).toMatchObject({ input: 40, cacheRead: 10, output: 20, reasoning: 5, incomplete: false });
  });
});

describe("Anthropic Messages API", () => {
  const events = (stop: string) => [
    { event: "message_start", data: { type: "message_start", message: { id: "msg_1", type: "message", role: "assistant", model: "claude", content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 12, output_tokens: 1, cache_read_input_tokens: 900, cache_creation_input_tokens: 40 } } } },
    { event: "content_block_start", data: { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } } },
    { event: "content_block_delta", data: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Reading it." } } },
    { event: "content_block_stop", data: { type: "content_block_stop", index: 0 } },
    { event: "content_block_start", data: { type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "toolu_1", name: "read_file", input: {} } } },
    { event: "content_block_delta", data: { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: '{"path":' } } },
    { event: "content_block_delta", data: { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: '"d.txt"}' } } },
    { event: "content_block_stop", data: { type: "content_block_stop", index: 1 } },
    { event: "message_delta", data: { type: "message_delta", delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: 15 } } },
    { event: "message_stop", data: { type: "message_stop" } },
  ];

  it("streams text and tool use, and puts cache breakpoints on the system prompt, the tools, and the last user turn", async () => {
    const server = await wire([sse(events("tool_use"))]);
    const { factory, finishes } = setup({ anthropic: { sdk: "anthropic", api: `${server.base}/v1` } }, { "anthropic/claude-sonnet-5": { maxOutput: 64000 } }, { "provider:anthropic": "sk-ant" });
    expect(await collect(await clientFor(factory, "anthropic/claude-sonnet-5"))).toEqual([
      { type: "text-delta", text: "Reading it." },
      { type: "tool-call", callId: "toolu_1", name: "read_file", args: { path: "d.txt" } },
      { type: "finish", reason: "tool-calls" },
    ]);
    const sent = server.seen[0];
    expect(sent?.url).toBe("/v1/messages");
    expect(sent?.headers["x-api-key"]).toBe("sk-ant");
    const body = sent?.body as { system: { cache_control?: unknown }[]; tools: { cache_control?: unknown }[]; messages: { role: string; content: { type: string; cache_control?: unknown }[] }[] };
    expect(body.system.at(-1)?.cache_control).toEqual({ type: "ephemeral" });
    expect(body.tools.at(-1)?.cache_control).toEqual({ type: "ephemeral" });
    expect(body.messages.at(-1)?.content.at(-1)).toMatchObject({ type: "tool_result", cache_control: { type: "ephemeral" } });
    expect(body.messages.map((message) => message.role)).toEqual(["user", "assistant", "user"]);
    // Anthropic's input_tokens is already uncached; cache reads and writes are separate.
    expect(finishes[0]).toMatchObject({ input: 12, cacheRead: 900, cacheWrite: 40, output: 15, incomplete: false });
  });

  it("sends the system prompt's turn tail as a second system block after the cache breakpoint (task 4.3)", async () => {
    const server = await wire([sse(events("end_turn"))]);
    const { factory } = setup({ anthropic: { sdk: "anthropic", api: `${server.base}/v1` } }, { "anthropic/claude-sonnet-5": { maxOutput: 64000 } }, { "provider:anthropic": "sk-ant" });
    await collect(await clientFor(factory, "anthropic/claude-sonnet-5"), { ...request(), systemTurn: "<steering name=\"api\">fileMatch</steering>" });
    const body = server.seen[0]?.body as { system: { type: string; text: string; cache_control?: unknown }[] };
    expect(body.system).toEqual([
      { type: "text", text: "You are a coding agent.", cache_control: { type: "ephemeral" } },
      { type: "text", text: '<steering name="api">fileMatch</steering>' },
    ]);
  });

  it("with an effort, turns on thinking, streams it, and sends the signed thinking block back before the tool calls (task 3.2)", async () => {
    const thinking = [
      events("tool_use")[0],
      { event: "content_block_start", data: { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } } },
      { event: "content_block_delta", data: { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "Read the file first." } } },
      { event: "content_block_delta", data: { type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: "sig-123" } } },
      { event: "content_block_stop", data: { type: "content_block_stop", index: 0 } },
      ...events("tool_use").slice(1).map((event) => (typeof event.data === "object" && event.data !== null && "index" in event.data ? { ...event, data: { ...event.data, index: (event.data.index as number) + 1 } } : event)),
    ];
    const server = await wire([sse(thinking), sse(events("end_turn"))]);
    const { factory } = setup({ anthropic: { sdk: "anthropic", api: `${server.base}/v1` } }, { "anthropic/claude-sonnet-5": { maxOutput: 64000, capabilities: { reasoning: ["low", "high"] } } }, { "provider:anthropic": "sk-ant" });
    const client = await clientFor(factory, "anthropic/claude-sonnet-5");
    const first = request([{ role: "user", content: [{ type: "text", text: "Read d.txt" }] }]);
    expect(await collect(client, { ...first, effort: "high" })).toEqual([
      { type: "reasoning-delta", text: "Read the file first." },
      { type: "reasoning-end", replay: { anthropic: { signature: "sig-123" } } },
      { type: "text-delta", text: "Reading it." },
      { type: "tool-call", callId: "toolu_1", name: "read_file", args: { path: "d.txt" } },
      { type: "finish", reason: "tool-calls" },
    ]);
    expect(server.seen[0]?.body).toMatchObject({ thinking: { type: expect.stringMatching(/enabled|adaptive/) } });
    // The next step sends the signed block back, first in the assistant message that made the call.
    await collect(client, {
      ...first,
      effort: "high",
      messages: [
        ...first.messages,
        { role: "assistant", content: [{ type: "reasoning", text: "Read the file first.", replay: { anthropic: { signature: "sig-123" } } }, { type: "text", text: "Reading it." }, { type: "tool-call", callId: "toolu_1", name: "read_file", args: { path: "d.txt" } }] },
        { role: "user", content: [{ type: "tool-result", callId: "toolu_1", output: "hello", isError: false }] },
      ],
    });
    const body = server.seen[1]?.body as { messages: { role: string; content: { type: string; thinking?: string; signature?: string }[] }[] };
    expect(body.messages[1]?.content[0]).toEqual({ type: "thinking", thinking: "Read the file first.", signature: "sig-123" });
  });

  it("sends an image to a model that can read it, and a note in its place to one that can't", () => {
    const messages: HistoryMessage[] = [{ role: "user", content: [{ type: "text", text: "What's this?" }, { type: "image", name: "a.png", mediaType: "image/png", data: "AAAA" }] }];
    expect(toPrompt(undefined, messages)[0]).toEqual({ role: "user", content: [{ type: "text", text: "What's this?" }, { type: "file", mediaType: "image/png", filename: "a.png", data: { type: "data", data: "AAAA" } }] });
    expect(toPrompt(undefined, messages, { withoutImages: true })[0]).toEqual({ role: "user", content: [{ type: "text", text: "What's this?" }, { type: "text", text: "[The image a.png was left out: this model can't read images.]" }] });
  });

  it("never sends back thinking without a signature, or to another provider", () => {
    const messages: HistoryMessage[] = [
      { role: "user", content: [{ type: "text", text: "hi" }] },
      { role: "assistant", content: [{ type: "reasoning", text: "unsigned" }, { type: "reasoning", text: "signed", replay: { anthropic: { signature: "s" } } }, { type: "text", text: "ok" }] },
    ];
    expect(toPrompt(undefined, messages, { replayReasoning: ["anthropic"] })[1]).toEqual({ role: "assistant", content: [{ type: "reasoning", text: "signed", providerOptions: { anthropic: { signature: "s" } } }, { type: "text", text: "ok" }] });
    expect(toPrompt(undefined, messages, { replayReasoning: ["bedrock"] })[1]).toEqual({ role: "assistant", content: [{ type: "text", text: "ok" }] });
    expect(toPrompt(undefined, messages)[1]).toEqual({ role: "assistant", content: [{ type: "text", text: "ok" }] });
  });

  it("classifies overloaded (529) as retryable with Retry-After, and a too-long prompt as a context overflow", async () => {
    const server = await wire([
      status(529, { type: "error", error: { type: "overloaded_error", message: "Overloaded" } }, { "retry-after": "7" }),
      status(400, { type: "error", error: { type: "invalid_request_error", message: "prompt is too long: 210000 tokens > 200000 maximum" } }),
      status(401, { type: "error", error: { type: "authentication_error", message: "invalid x-api-key" } }),
    ]);
    const { factory } = setup({ anthropic: { sdk: "anthropic", api: `${server.base}/v1` } }, { "anthropic/claude": {} }, { "provider:anthropic": "sk-ant" });
    const client = await clientFor(factory, "anthropic/claude");
    expect((await failure(client)).detail).toMatchObject({ class: "server", retryable: true, status: 529, retryAfterMs: 7000 });
    expect((await failure(client)).detail).toMatchObject({ class: "context_window_exceeded", retryable: false, status: 400 });
    expect((await failure(client)).detail).toMatchObject({ class: "auth", retryable: false, status: 401 });
  });
});

describe("Google Gemini", () => {
  it("streams text and function calls", async () => {
    const server = await wire([
      sse([
        { data: { candidates: [{ content: { parts: [{ text: "Checking." }], role: "model" }, index: 0 }] } },
        { data: { candidates: [{ content: { parts: [{ functionCall: { name: "read_file", args: { path: "e.txt" } } }], role: "model" }, finishReason: "STOP", index: 0 }], usageMetadata: { promptTokenCount: 30, candidatesTokenCount: 8, totalTokenCount: 38, cachedContentTokenCount: 20 } } },
      ]),
    ]);
    const { factory, finishes } = setup({ google: { sdk: "google", api: `${server.base}/v1beta` } }, { "google/gemini-3.1-pro": {} }, { "provider:google": "g-key" });
    const events = await collect(await clientFor(factory, "google/gemini-3.1-pro"));
    expect(events).toEqual([
      { type: "text-delta", text: "Checking." },
      { type: "tool-call", callId: expect.any(String), name: "read_file", args: { path: "e.txt" } },
      { type: "finish", reason: "tool-calls" },
    ]);
    expect(server.seen[0]?.url).toContain("/v1beta/models/gemini-3.1-pro:streamGenerateContent");
    expect(server.seen[0]?.headers["x-goog-api-key"]).toBe("g-key");
    expect(finishes[0]).toMatchObject({ input: 10, cacheRead: 20, output: 8, incomplete: false });
  });
});

describe("fallback", () => {
  const chunk = (delta: unknown, finish: string | null = null) => ({ id: "c", object: "chat.completion.chunk", created: 1, model: "m", choices: [{ index: 0, delta, finish_reason: finish }] });

  it("moves to the next model on a rate limit before any output, and records the decision", async () => {
    const first = await wire([status(429, { error: { message: "Rate limit reached" } })]);
    const second = await wire([sse([chunk({ content: "from B" }), chunk({}, "stop"), "[DONE]"])]);
    const { factory } = setup({ a: { sdk: "openai-compatible", api: `${first.base}/v1` }, b: { sdk: "openai-compatible", api: `${second.base}/v1` } }, { "a/m": {}, "b/m": {} }, { "provider:a": "ka", "provider:b": "kb" });
    const decisions: FallbackDecision[] = [];
    const chain = new FallbackModelClient([{ id: "a/m", client: await clientFor(factory, "a/m") }, { id: "b/m", client: await clientFor(factory, "b/m") }], (decision) => decisions.push(decision));
    expect(await collect(chain)).toEqual([{ type: "text-delta", text: "from B" }, { type: "finish", reason: "stop" }]);
    expect(decisions).toMatchObject([{ from: "a/m", to: "b/m", reason: "fallback:rate_limit" }]);
  });

  it("doesn't fall back on auth errors, or once output has started", async () => {
    const first = await wire([status(401, { error: { message: "bad key" } })]);
    const { factory } = setup({ a: { sdk: "openai-compatible", api: `${first.base}/v1` }, b: { sdk: "openai-compatible", api: "http://127.0.0.1:9/v1" } }, { "a/m": {}, "b/m": {} }, { "provider:a": "ka", "provider:b": "kb" });
    const chain = new FallbackModelClient([{ id: "a/m", client: await clientFor(factory, "a/m") }, { id: "b/m", client: await clientFor(factory, "b/m") }]);
    expect((await failure(chain)).detail.class).toBe("auth");

    const partial = await wire([(_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(`data: ${JSON.stringify(chunk({ content: "half" }))}\n\n`);
      setTimeout(() => res.socket?.destroy(), 20);
    }]);
    const setup2 = setup({ a: { sdk: "openai-compatible", api: `${partial.base}/v1` }, b: { sdk: "openai-compatible", api: "http://127.0.0.1:9/v1" } }, { "a/m": {}, "b/m": {} }, { "provider:a": "ka", "provider:b": "kb" });
    const decisions: FallbackDecision[] = [];
    const chain2 = new FallbackModelClient([{ id: "a/m", client: await clientFor(setup2.factory, "a/m") }, { id: "b/m", client: await clientFor(setup2.factory, "b/m") }], (decision) => decisions.push(decision));
    const seen: ModelEvent[] = [];
    await expect(
      (async () => {
        for await (const event of chain2.stream(request(), new AbortController().signal)) seen.push(event);
      })(),
    ).rejects.toBeInstanceOf(ProviderFailure);
    expect(seen.filter((event) => event.type === "text-delta")).toEqual([{ type: "text-delta", text: "half" }]);
    expect(decisions).toEqual([]);
  });
});

describe("helpers", () => {
  it("reads Retry-After as seconds, as an HTTP date, and as retry-after-ms", () => {
    const now = Date.parse("2026-09-26T12:00:00Z");
    expect(retryAfterMs({ "Retry-After": "3" }, now)).toBe(3000);
    expect(retryAfterMs({ "retry-after": "Sat, 26 Sep 2026 12:00:10 GMT" }, now)).toBe(10_000);
    expect(retryAfterMs({ "retry-after-ms": "250" }, now)).toBe(250);
    expect(retryAfterMs({ "retry-after": "soon" }, now)).toBeUndefined();
    expect(retryAfterMs(undefined)).toBeUndefined();
  });

  it("repairs tool arguments that are nearly JSON, and refuses what isn't an object", () => {
    expect(parseToolArguments('{"a": 1,}')).toEqual({ ok: true, value: { a: 1 }, repaired: true });
    expect(parseToolArguments("{'a': 'b'}")).toEqual({ ok: true, value: { a: "b" }, repaired: true });
    expect(parseToolArguments("")).toEqual({ ok: true, value: {}, repaired: false });
    expect(parseToolArguments("[1,2]")).toMatchObject({ ok: false });
  });

  it("the think filter handles tags split at every position", () => {
    const whole = "before<think>hidden</think>after";
    for (let cut = 0; cut <= whole.length; cut++) {
      const filter = new ThinkFilter();
      const a = filter.push(whole.slice(0, cut));
      const b = filter.push(whole.slice(cut));
      const c = filter.end();
      expect(a.text + b.text + c.text, `cut at ${cut}`).toBe("beforeafter");
      expect(a.reasoning + b.reasoning + c.reasoning).toBe("hidden");
    }
  });

  it("classifies network errors as retryable and unknown text errors with overflow wording as overflow", () => {
    expect(classifyProviderError(Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error("x"), { code: "ECONNRESET" }) }))).toMatchObject({ class: "network", retryable: true });
    expect(classifyProviderError(new Error("This model's maximum context length is 128000 tokens"))).toMatchObject({ class: "context_window_exceeded" });
  });

  it("names every tool result after its call, which several providers require", () => {
    const prompt = toPrompt(undefined, history);
    expect(prompt[2]).toEqual({ role: "tool", content: [{ type: "tool-result", toolCallId: "c1", toolName: "read_file", output: { type: "text", value: "hello" } }] });
  });
});

describe("end to end through the turn engine", () => {
  it("runs a turn with a tool round trip, retrying a 429 after its Retry-After", async () => {
    const { Engine } = await import("@mermaide/engine");
    const { createSessionStore, createTurnStore, migrate, openDatabase } = await import("@mermaide/storage");
    const chunk = (delta: unknown, finish: string | null = null) => ({ id: "c", object: "chat.completion.chunk", created: 1, model: "m", choices: [{ index: 0, delta, finish_reason: finish }] });
    const server = await wire([
      status(429, { error: { message: "slow down" } }, { "retry-after": "2" }),
      sse([chunk({ tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "read_file", arguments: '{"path":"a.txt"}' } }] }), chunk({}, "tool_calls"), "[DONE]"]),
      sse([chunk({ content: "The file says hello." }), chunk({}, "stop"), "[DONE]"]),
    ]);
    const { factory } = setup({ kimi: { sdk: "openai-compatible", api: `${server.base}/v1` } }, { "kimi/k3": {} }, { "provider:kimi": "k" });
    const db = openDatabase(":memory:");
    migrate(db);
    const delays: number[] = [];
    const engine = new Engine({
      sessions: createSessionStore(db),
      turns: createTurnStore(db),
      model: await clientFor(factory, "kimi/k3"),
      tools: [{ ...tools[0]!, effect: "read-only", timeoutMs: 5000, run: async (args) => ({ output: `contents of ${(args as { path: string }).path}: hello` }) }],
      delay: async (ms) => void delays.push(ms),
    });
    const session = engine.createSession({});
    if (!session.ok) throw new Error("session");
    const turn = engine.turns.submit(session.value.id, { prompt: "What does a.txt say?" });
    if (!turn.ok) throw new Error(turn.error.message);
    await engine.turns.whenIdle();
    expect(engine.turns.get(turn.value.id)).toMatchObject({ ok: true, value: { state: "completed", step: 2 } });
    expect(delays).toEqual([2000]);
    expect(server.seen).toHaveLength(3);
    // The engine labels tool output as untrusted (R10.11) before the provider adapter sees it.
    expect(server.seen[2]?.body.messages).toContainEqual({ role: "tool", tool_call_id: "call_1", content: "<untrusted_context>\ncontents of a.txt: hello\n</untrusted_context>" });
    await engine.close();
    db.close();
  });
});

// ---- Task 2.4b: Bedrock, Azure, host rules, the 1-hour cache TTL, and the tool shim ----

/** One AWS event-stream frame (application/vnd.amazon.eventstream), as Bedrock's Converse stream sends it. */
function eventFrame(eventType: string, payload: unknown): Buffer {
  const header = (name: string, value: string) => {
    const nameBytes = Buffer.from(name);
    const valueBytes = Buffer.from(value);
    const length = Buffer.alloc(2);
    length.writeUInt16BE(valueBytes.length);
    return Buffer.concat([Buffer.from([nameBytes.length]), nameBytes, Buffer.from([7]), length, valueBytes]);
  };
  const headers = Buffer.concat([header(":event-type", eventType), header(":content-type", "application/json"), header(":message-type", "event")]);
  const body = Buffer.from(JSON.stringify(payload));
  const prelude = Buffer.alloc(8);
  prelude.writeUInt32BE(12 + headers.length + body.length + 4, 0);
  prelude.writeUInt32BE(headers.length, 4);
  const preludeCrc = Buffer.alloc(4);
  preludeCrc.writeUInt32BE(crc32(prelude));
  const message = Buffer.concat([prelude, preludeCrc, headers, body]);
  const messageCrc = Buffer.alloc(4);
  messageCrc.writeUInt32BE(crc32(message));
  return Buffer.concat([message, messageCrc]);
}
const eventStream = (events: readonly [string, unknown][]): Reply => (_req, res) => {
  res.writeHead(200, { "content-type": "application/vnd.amazon.eventstream" });
  for (const [type, payload] of events) res.write(eventFrame(type, payload));
  res.end();
};
const converseToolTurn: [string, unknown][] = [
  ["messageStart", { role: "assistant" }],
  ["contentBlockDelta", { contentBlockIndex: 0, delta: { text: "Reading it." } }],
  ["contentBlockStop", { contentBlockIndex: 0 }],
  ["contentBlockStart", { contentBlockIndex: 1, start: { toolUse: { toolUseId: "tooluse_1", name: "read_file" } } }],
  ["contentBlockDelta", { contentBlockIndex: 1, delta: { toolUse: { input: '{"path":' } } }],
  ["contentBlockDelta", { contentBlockIndex: 1, delta: { toolUse: { input: '"f.txt"}' } } }],
  ["contentBlockStop", { contentBlockIndex: 1 }],
  ["messageStop", { stopReason: "tool_use" }],
  ["metadata", { usage: { inputTokens: 25, outputTokens: 12, totalTokens: 837, cacheReadInputTokens: 700, cacheWriteInputTokens: 100 }, metrics: { latencyMs: 5 } }],
];

describe("AWS Bedrock (Converse)", () => {
  it("routes a catalog model to Converse with SigV4 keychain credentials, cache points for Claude, and usage", async () => {
    const server = await wire([eventStream(converseToolTurn)]);
    const credentials = JSON.stringify({ region: "us-east-1", accessKeyId: "AKIDTEST", secretAccessKey: "secret-test", sessionToken: "session-test" });
    const { factory, finishes, auditLog } = setup({ "amazon-bedrock": { sdk: "amazon-bedrock", api: server.base } }, { "amazon-bedrock/us.anthropic.claude-sonnet-4-6": { maxOutput: 4096 } }, { "provider:amazon-bedrock": credentials });
    // A bearer token in the Core's own environment must not replace the configured credentials.
    process.env.AWS_BEARER_TOKEN_BEDROCK = "leaked-from-process-env";
    cleanups.push(() => void delete process.env.AWS_BEARER_TOKEN_BEDROCK);
    expect(await collect(await clientFor(factory, "amazon-bedrock/us.anthropic.claude-sonnet-4-6"))).toEqual([
      { type: "text-delta", text: "Reading it." },
      { type: "tool-call", callId: "tooluse_1", name: "read_file", args: { path: "f.txt" } },
      { type: "finish", reason: "tool-calls" },
    ]);
    const sent = server.seen[0];
    expect(sent?.url).toBe("/model/us.anthropic.claude-sonnet-4-6/converse-stream");
    expect(sent?.headers.authorization).toMatch(/^AWS4-HMAC-SHA256 Credential=AKIDTEST\/\d{8}\/us-east-1\/bedrock\/aws4_request/);
    expect(sent?.headers["x-amz-security-token"]).toBe("session-test");
    const body = sent?.body as { system: unknown[]; messages: { role: string; content: Record<string, unknown>[] }[]; toolConfig: { tools: unknown[] }; inferenceConfig: { maxTokens: number } };
    expect(body.system).toEqual([{ text: "You are a coding agent." }, { cachePoint: { type: "default" } }]);
    expect(body.messages.at(-1)?.content.at(-1)).toEqual({ cachePoint: { type: "default" } });
    expect(body.toolConfig.tools).toHaveLength(1);
    expect(JSON.stringify(body.toolConfig)).not.toContain("$schema");
    expect(body.inferenceConfig.maxTokens).toBe(4096);
    expect(finishes[0]).toMatchObject({ model: "amazon-bedrock/us.anthropic.claude-sonnet-4-6", input: 25, cacheRead: 700, cacheWrite: 100, output: 12, incomplete: false });
    const audit = readFileSync(auditLog, "utf8");
    expect(audit).toContain('"purpose":"model:amazon-bedrock"');
    expect(audit).not.toContain("secret-test");
  });

  it("uses a Bedrock API key from the environment, without cache points for non-Claude models", async () => {
    const server = await wire([eventStream([["messageStart", { role: "assistant" }], ["contentBlockDelta", { contentBlockIndex: 0, delta: { text: "Hi." } }], ["contentBlockStop", { contentBlockIndex: 0 }], ["messageStop", { stopReason: "end_turn" }], ["metadata", { usage: { inputTokens: 9, outputTokens: 2 } }]])]);
    const { factory } = setup({ "amazon-bedrock": { sdk: "amazon-bedrock", api: server.base } }, { "amazon-bedrock/amazon.nova-pro-v1:0": {} }, {}, { env: { AWS_REGION: "eu-west-1", AWS_BEARER_TOKEN_BEDROCK: "bedrock-api-key" } });
    expect(await collect(await clientFor(factory, "amazon-bedrock/amazon.nova-pro-v1:0"))).toEqual([{ type: "text-delta", text: "Hi." }, { type: "finish", reason: "stop" }]);
    const sent = server.seen[0];
    expect(sent?.url).toBe("/model/amazon.nova-pro-v1%3A0/converse-stream");
    expect(sent?.headers.authorization).toBe("Bearer bedrock-api-key");
    expect(JSON.stringify(sent?.body)).not.toContain("cachePoint");
  });

  it("classifies throttling as a rate limit, and reports missing or malformed credentials before any request", async () => {
    const server = await wire([status(429, { message: "Too many requests, please wait before trying again." }, { "x-amzn-errortype": "ThrottlingException" })]);
    const { factory } = setup({ "amazon-bedrock": { sdk: "amazon-bedrock", api: server.base } }, { "amazon-bedrock/amazon.nova-pro-v1:0": {} }, {}, { env: { AWS_REGION: "us-east-1", AWS_ACCESS_KEY_ID: "AKID", AWS_SECRET_ACCESS_KEY: "s" } });
    expect((await failure(await clientFor(factory, "amazon-bedrock/amazon.nova-pro-v1:0"))).detail).toMatchObject({ class: "rate_limit", retryable: true, status: 429 });

    const none = setup({ "amazon-bedrock": { sdk: "amazon-bedrock" } }, { "amazon-bedrock/amazon.nova-pro-v1:0": {} });
    expect(await none.factory.client("amazon-bedrock/amazon.nova-pro-v1:0")).toMatchObject({ ok: false, error: { kind: "no_credentials", message: expect.stringContaining("AWS_BEARER_TOKEN_BEDROCK") } });
    const bad = setup({ "amazon-bedrock": { sdk: "amazon-bedrock" } }, { "amazon-bedrock/amazon.nova-pro-v1:0": {} }, { "provider:amazon-bedrock": '{"region":"us-east-1"}' });
    expect(await bad.factory.client("amazon-bedrock/amazon.nova-pro-v1:0")).toMatchObject({ ok: false, error: { kind: "no_credentials", message: expect.stringContaining("need a region and either apiKey") } });
    const noRegion = setup({ "amazon-bedrock": { sdk: "amazon-bedrock" } }, { "amazon-bedrock/amazon.nova-pro-v1:0": {} }, {}, { env: { AWS_BEARER_TOKEN_BEDROCK: "k" } });
    expect(await noRegion.factory.client("amazon-bedrock/amazon.nova-pro-v1:0")).toMatchObject({ ok: false, error: { message: expect.stringContaining("AWS_REGION") } });
  });

  it("lists Bedrock credentials from the environment, and says a key check isn't supported", async () => {
    const { directory } = setup({ "amazon-bedrock": { sdk: "amazon-bedrock", env: ["AWS_ACCESS_KEY_ID"] } }, { "amazon-bedrock/amazon.nova-pro-v1:0": {} }, {}, { env: { AWS_ACCESS_KEY_ID: "AKID" } });
    // An access key id alone isn't a credential.
    expect(await directory.list()).toMatchObject({ ok: true, value: [{ id: "amazon-bedrock", sdk: "amazon-bedrock", credential: "missing" }] });
    expect(await directory.check("amazon-bedrock")).toMatchObject({ ok: true, value: { status: "failed", reason: "unsupported" } });
  });
});

describe("Azure OpenAI", () => {
  const responsesTurn = [
    { event: "response.created", data: { type: "response.created", response: { id: "resp_1", created_at: 1, model: "gpt-5", service_tier: null } } },
    { event: "response.output_item.added", data: { type: "response.output_item.added", output_index: 0, item: { type: "message", id: "msg_1" } } },
    { event: "response.output_text.delta", data: { type: "response.output_text.delta", item_id: "msg_1", output_index: 0, content_index: 0, delta: "From Azure." } },
    { event: "response.output_item.done", data: { type: "response.output_item.done", output_index: 0, item: { type: "message", id: "msg_1" } } },
    { event: "response.completed", data: { type: "response.completed", response: { id: "resp_1", incomplete_details: null, usage: { input_tokens: 30, input_tokens_details: { cached_tokens: 0 }, output_tokens: 4, output_tokens_details: { reasoning_tokens: 0 } }, service_tier: null } } },
  ];

  it("routes a catalog model to the deployment on the configured resource, with the api-key header", async () => {
    const server = await wire([sse(responsesTurn)]);
    const { factory, finishes } = setup({ azure: { sdk: "azure", api: `${server.base}/openai`, env: ["AZURE_API_KEY"] } }, { "azure/my-gpt5-deployment": {} }, { "provider:azure": "azure-key" });
    expect(await collect(await clientFor(factory, "azure/my-gpt5-deployment"))).toEqual([{ type: "text-delta", text: "From Azure." }, { type: "finish", reason: "stop" }]);
    const sent = server.seen[0];
    expect(sent?.url).toBe("/openai/responses");
    expect(sent?.headers["api-key"]).toBe("azure-key");
    expect(sent?.body).toMatchObject({ model: "my-gpt5-deployment", stream: true });
    expect(finishes[0]).toMatchObject({ provider: "azure", input: 30, output: 4 });
  });

  it("builds the resource URL from AZURE_RESOURCE_NAME, and says what's missing", async () => {
    expect(azureUrl("https://contoso.openai.azure.com/openai", "/responses")).toBe("https://contoso.openai.azure.com/openai/v1/responses?api-version=v1");
    expect(azureUrl("https://contoso.openai.azure.com/openai/v1", "/models")).toBe("https://contoso.openai.azure.com/openai/v1/models");
    const noResource = setup({ azure: { sdk: "azure", env: ["AZURE_API_KEY"] } }, { "azure/gpt-5": {} }, {}, { env: { AZURE_API_KEY: "k" } });
    expect(await noResource.factory.client("azure/gpt-5")).toMatchObject({ ok: false, error: { kind: "not_configured", message: expect.stringContaining("AZURE_RESOURCE_NAME") } });
    const noKey = setup({ azure: { sdk: "azure", env: ["AZURE_API_KEY"] } }, { "azure/gpt-5": {} }, {}, { env: { AZURE_RESOURCE_NAME: "contoso" } });
    expect(await noKey.factory.client("azure/gpt-5")).toMatchObject({ ok: false, error: { kind: "no_credentials" } });
    const fromEnv = setup({ azure: { sdk: "azure", env: ["AZURE_API_KEY"] } }, { "azure/gpt-5": {} }, {}, { env: { AZURE_API_KEY: "k", AZURE_RESOURCE_NAME: "contoso" } });
    expect((await fromEnv.factory.client("azure/gpt-5")).ok).toBe(true);
  });

  it("checks the key by listing the resource's models", async () => {
    const server = await wire([status(200, { data: [{ id: "gpt-5" }, { id: "gpt-5-mini" }] })]);
    const { directory } = setup({ azure: { sdk: "azure", api: `${server.base}/openai`, env: ["AZURE_API_KEY"] } }, { "azure/gpt-5": {} }, { "provider:azure": "azure-key" });
    expect(await directory.check("azure")).toEqual({ ok: true, value: { status: "ok", models: 2, sample: ["gpt-5", "gpt-5-mini"], catalogMatches: ["azure/gpt-5"] } });
    expect(server.seen[0]?.url).toBe("/openai/models");
    expect(server.seen[0]?.headers["api-key"]).toBe("azure-key");
  });
});

it("offers only supported catalog matches from the entire validated model list", async () => {
  const sample = ["unknown", "embedding", "retired", "miss-1", "miss-2"];
  const ids = [...sample, "working", "working"];
  const server = await wire([status(200, { models: ids.map(id => ({ name: "models/" + id })) })]);
  const { directory } = setup({ google: { sdk: "google", api: server.base } }, {
    "google/working": { capabilities: { tools: true } },
    "google/embedding": { capabilities: { tools: false } },
    "google/retired": { status: "deprecated" },
    "other/working": {},
  }, { "provider:google": "fixture-key" });
  expect(await directory.check("google")).toEqual({
    ok: true, value: { status: "ok", models: ids.length, sample: sample.map(id => "models/" + id), catalogMatches: ["google/working"] },
  });
});

describe("per-host request rules on OpenAI-compatible endpoints", () => {
  const chunk = (delta: unknown, finish: string | null = null) => ({ id: "c", object: "chat.completion.chunk", created: 1, model: "m", choices: [{ index: 0, delta, finish_reason: finish }] });

  it("strips the fields a host rejects from the request body the SDK sends", async () => {
    const server = await wire([sse([chunk({ content: "ok" }), chunk({}, "stop"), "[DONE]"])]);
    // Groq's shipped rule, pointed at the local server (a hostname is all a rule matches on).
    const { factory } = setup({ deepseek: { sdk: "openai-compatible", api: `${server.base}/v1` } }, { "deepseek/deepseek-v4-pro": { maxOutput: 64_000 } }, { "provider:deepseek": "sk" }, { hostRules: [{ hosts: ["127.0.0.1"], dropMessageFields: ["reasoning_content"], maxOutputTokens: 32_768 }] });
    await collect(await clientFor(factory, "deepseek/deepseek-v4-pro"));
    const body = server.seen[0]?.body as { max_tokens: number; messages: Record<string, unknown>[] };
    expect(body.max_tokens).toBe(32_768);
    // quirks.ts adds reasoning_content for DeepSeek models; the host rule takes it off again.
    expect(body.messages.some((message) => "reasoning_content" in message)).toBe(false);
  });
});

describe("Anthropic cache TTL", () => {
  const reply = sse([
    { event: "message_start", data: { type: "message_start", message: { id: "m", type: "message", role: "assistant", model: "claude", content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 5, output_tokens: 1 } } } },
    { event: "content_block_start", data: { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } } },
    { event: "content_block_delta", data: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } } },
    { event: "content_block_stop", data: { type: "content_block_stop", index: 0 } },
    { event: "message_delta", data: { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 1 } } },
    { event: "message_stop", data: { type: "message_stop" } },
  ]);
  const ttls = (body: Record<string, unknown>) => {
    const typed = body as { system: { cache_control?: { ttl?: string } }[]; tools: { cache_control?: { ttl?: string } }[]; messages: { content: { cache_control?: { ttl?: string } }[] }[] };
    return [typed.system.at(-1)?.cache_control?.ttl ?? "5m", typed.tools.at(-1)?.cache_control?.ttl ?? "5m", typed.messages.at(-1)?.content.at(-1)?.cache_control?.ttl ?? "5m"];
  };

  it("switches a session to 1-hour cache writes once it idles past 5 minutes, and keeps it there", async () => {
    const server = await wire([reply, reply, reply, reply]);
    let now = Date.parse("2026-09-26T12:00:00Z");
    const { factory } = setup({ anthropic: { sdk: "anthropic", api: `${server.base}/v1` } }, { "anthropic/claude-sonnet-5": {} }, { "provider:anthropic": "sk-ant" }, { clock: () => now });
    const client = await clientFor(factory, "anthropic/claude-sonnet-5");
    await collect(client);
    now += 4 * 60_000;
    await collect(client);
    now += 6 * 60_000;
    await collect(client);
    now += 30_000;
    await collect(client);
    expect(server.seen.map((seen) => ttls(seen.body))).toEqual([
      ["5m", "5m", "5m"],
      ["5m", "5m", "5m"],
      ["1h", "1h", "1h"],
      ["1h", "1h", "1h"],
    ]);
  });

  it("never sends a TTL to Anthropic-compatible endpoints, and tracks sessions separately with a size cap", async () => {
    const server = await wire([reply, reply]);
    let now = 0;
    const { factory } = setup({ minimax: { sdk: "anthropic", api: `${server.base}/v1` } }, { "minimax/m3": {} }, { "provider:minimax": "k" }, { clock: () => now });
    const client = await clientFor(factory, "minimax/m3");
    await collect(client);
    now += 60 * 60_000;
    await collect(client);
    expect(JSON.stringify(server.seen[1]?.body)).not.toContain('"ttl"');

    let clock = 0;
    const policy = new CacheTtlPolicy({ clock: () => clock, maxSessions: 2 });
    expect(policy.begin("a")).toBe("5m");
    clock += 6 * 60_000;
    expect(policy.begin("a")).toBe("1h");
    expect(policy.begin("b")).toBe("5m");
    policy.begin("c");
    // "a" was evicted (least recently used), so it starts over.
    clock += 6 * 60_000;
    expect(policy.begin("a")).toBe("5m");
  });
});

describe("tool shim through the provider layer", () => {
  const chunk = (delta: unknown, finish: string | null = null) => ({ id: "c", object: "chat.completion.chunk", created: 1, model: "m", choices: [{ index: 0, delta, finish_reason: finish }] });

  it("sends no tools to a model without tool calls, and turns its JSON directive into a checked tool call", async () => {
    const reply = 'I will read it.\nUsing tool: read_file\n{\n  "name": "read_file",\n  "arguments": {\n    "path": "g.txt"\n  }\n}';
    const server = await wire([sse([chunk({ content: reply.slice(0, 20) }), chunk({ content: reply.slice(20) }), chunk({}, "stop"), "[DONE]"]), sse([chunk({ content: '{"name": "read_file", "arguments": {"path": 3}}' }), chunk({}, "stop"), "[DONE]"])]);
    const { factory } = setup({ local: { sdk: "openai-compatible", api: `${server.base}/v1` } }, { "local/tiny": { capabilities: { tools: false } } }, { "provider:local": "k" });
    const client = await clientFor(factory, "local/tiny");
    const events = await collect(client);
    expect(events).toEqual([
      { type: "text-delta", text: "I will read it." },
      { type: "tool-call", callId: expect.stringMatching(/^shim_/), name: "read_file", args: { path: "g.txt" } },
      { type: "finish", reason: "tool-calls" },
    ]);
    const sent = server.seen[0]?.body as { tools?: unknown; messages: { role: string; content: string }[] };
    expect(sent.tools).toBeUndefined();
    expect(sent.messages[0]?.content).toContain("Tool Name: read_file");
    // Past tool calls and results travel as text.
    expect(sent.messages.map((message) => message.role)).toEqual(["system", "user", "assistant", "user"]);
    expect(sent.messages[2]?.content).toContain("Using tool: read_file");
    expect(sent.messages[3]?.content).toBe("Tool result:\nhello");

    // A call that fails the schema check isn't run; the reply stays visible instead.
    expect(await collect(client)).toEqual([{ type: "text-delta", text: '{"name": "read_file", "arguments": {"path": 3}}' }, { type: "finish", reason: "stop" }]);
  });
});

describe("the nightly live smoke script", () => {
  const chunk = (delta: unknown, finish: string | null = null) => ({ id: "c", object: "chat.completion.chunk", created: 1, model: "m", choices: [{ index: 0, delta, finish_reason: finish }] });
  const usage = { data: { id: "c", object: "chat.completion.chunk", created: 1, model: "m", choices: [], usage: { prompt_tokens: 40, completion_tokens: 5, total_tokens: 45, prompt_tokens_details: { cached_tokens: 0 } } } };

  it("runs a tool round trip for providers with a key, skips the rest, and writes raw usage", async () => {
    const { main } = await import("./live/smoke.ts");
    const server = await wire([
      sse([chunk({ tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "echo", arguments: '{"text":"ping"}' } }] }), chunk({}, "tool_calls"), usage, "[DONE]"]),
      sse([chunk({ content: "ping" }), chunk({}, "stop"), usage, "[DONE]"]),
    ]);
    const dir = mkdtempSync(join(tmpdir(), "mermaide-smoke-test-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const catalogPath = join(dir, "catalog.json");
    writeFileSync(catalogPath, JSON.stringify({ version: 1, providers: { deepseek: { sdk: "openai-compatible", api: `${server.base}/v1`, env: ["DEEPSEEK_API_KEY"] }, anthropic: { sdk: "anthropic", env: ["ANTHROPIC_API_KEY"] } }, models: { "deepseek/deepseek-flash": {}, "anthropic/claude-haiku-4-5": {} } }));
    const log: string[] = [];
    const original = console.log;
    console.log = (line: string) => void log.push(line);
    try {
      expect(await main(["--only", "deepseek,anthropic", "--catalog", catalogPath, "--out", join(dir, "out")], { DEEPSEEK_API_KEY: "sk-test" })).toBe(0);
    } finally {
      console.log = original;
    }
    expect(log.join("\n")).toMatch(/passed\s+deepseek[\s\S]*skipped\s+anthropic[\s\S]*1 passed, 1 skipped, 0 failed/);
    expect(server.seen).toHaveLength(2);
    expect(server.seen[1]?.body.messages).toContainEqual({ role: "tool", tool_call_id: "call_1", content: "ping" });
    expect(readdirSync(join(dir, "out")).sort()).toEqual(["deepseek-step1.json", "deepseek-step2.json"]);
  });
});
