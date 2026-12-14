import type { LanguageModelV4, LanguageModelV4StreamPart } from "@ai-sdk/provider";
import type { ModelRequest } from "@mermaide/engine";
import { SessionId, TurnId } from "@mermaide/protocol";
import { afterEach, expect, it, vi } from "vitest";
import { ProviderModelClient, type ProviderAdmission } from "../src/client.ts";

afterEach(() => vi.useRealTimers());
const request: ModelRequest = { sessionId: SessionId.parse("ses_00000000000000000000000001"), turnId: TurnId.parse("trn_00000000000000000000000001"), step: 1, messages: [{ role: "user", content: [{ type: "text", text: "hello" }] }], tools: [] };
const parts: LanguageModelV4StreamPart[] = [
  { type: "text-delta", id: "t", delta: "hello" },
  { type: "finish", finishReason: { unified: "stop", raw: "stop" }, usage: { inputTokens: { total: 2, noCache: 2, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 1, text: 1, reasoning: 0 } } },
];
const model = (calls: unknown[], events: string[] = []) => ({
  doStream: async (input: unknown) => { calls.push(input); events.push("network"); return { stream: new ReadableStream<LanguageModelV4StreamPart>({ start(controller) { for (const part of parts) controller.enqueue(part); controller.close(); } }) }; },
}) as unknown as LanguageModelV4;
const lease = (events: string[], cap = 64): ProviderAdmission => ({ maxOutputTokens: cap, dispatched: () => events.push("dispatch"), finish: (_info, receipt) => events.push("settle:" + String(receipt)), close: () => events.push("close") });
async function drain(client: ProviderModelClient, signal = new AbortController().signal) { for await (const _ of client.stream(request, signal)) { /* consume the real adapter */ } }

it("denies before starting any provider request", async () => {
  const calls: unknown[] = [];
  const client = new ProviderModelClient({ model: () => model(calls), prepare: async () => { throw new Error("budget reached"); } });
  await expect(drain(client)).rejects.toThrow("budget reached");
  expect(calls).toHaveLength(0);
});

it("caps output and settles the same attempt after recording its usage", async () => {
  const calls: unknown[] = [], events: string[] = [];
  const client = new ProviderModelClient({ model: () => model(calls, events), maxOutputTokens: 128,
    prepare: async () => { events.push("reserve"); return lease(events); },
    onFinish: () => { events.push("usage"); return "llm-receipt"; },
  });
  await drain(client);
  expect(calls).toHaveLength(1);
  expect(calls[0]).toMatchObject({ maxOutputTokens: 64 });
  expect(events).toEqual(["reserve", "dispatch", "network", "usage", "settle:llm-receipt", "close"]);
});

it("keeps independent leases for overlapping attempts on a cached client", async () => {
  const events: string[] = [];
  let next = 0;
  const client = new ProviderModelClient({ model: () => model([]), prepare: async () => {
    const id = ++next;
    return { maxOutputTokens: 64, dispatched: () => events.push("dispatch:" + id), finish: () => events.push("settle:" + id), close: () => events.push("close:" + id) };
  } });
  await Promise.all([drain(client), drain(client)]);
  expect(next).toBe(2);
  for (const id of [1, 2]) expect(events.filter(event => event.endsWith(":" + id))).toEqual(["dispatch:" + id, "settle:" + id, "close:" + id]);
});

it("closes dispatched leases when the consumer cancels before usage arrives", async () => {
  const events: string[] = [];
  const client = new ProviderModelClient({ model: () => model([]), prepare: async () => lease(events) });
  const iterator = client.stream(request, new AbortController().signal)[Symbol.asyncIterator]();
  expect((await iterator.next()).value).toMatchObject({ type: "text-delta" });
  await iterator.return?.();
  expect(events).toEqual(["dispatch", "close"]);
});

it("releases a cancelled admission without dispatching", async () => {
  const calls: unknown[] = [], events: string[] = [];
  const controller = new AbortController();
  const client = new ProviderModelClient({ model: () => model(calls), prepare: async () => { controller.abort(); return lease(events); } });
  await expect(drain(client, controller.signal)).rejects.toThrow();
  expect(calls).toHaveLength(0);
  expect(events).toEqual(["close"]);
});

it("keeps the stream alive while waiting for a budget decision without sending", async () => {
  vi.useFakeTimers();
  const calls: unknown[] = [], events: string[] = [];
  let resume!: (value: ProviderAdmission) => void;
  const client = new ProviderModelClient({ model: () => model(calls), prepare: () => new Promise(resolve => { resume = resolve; }) });
  const iterator = client.stream(request, new AbortController().signal)[Symbol.asyncIterator]();
  const pending = iterator.next();
  await vi.advanceTimersByTimeAsync(5000);
  expect((await pending).value).toMatchObject({ type: "keepalive" });
  expect(calls).toHaveLength(0);
  resume(lease(events));
  expect((await iterator.next()).value).toMatchObject({ type: "text-delta" });
  await iterator.return?.();
  expect(events).toEqual(["dispatch", "close"]);
});
