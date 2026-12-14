import { expect, it } from "vitest";
import type { LanguageModelV4, LanguageModelV4StreamPart } from "@ai-sdk/provider";
import type { ModelRequest } from "@mermaide/engine";
import { SessionId, TurnId } from "@mermaide/protocol";
import { ProviderModelClient } from "../src/client.ts";
const request: ModelRequest = { sessionId: SessionId.parse('ses_00000000000000000000000001'), turnId: TurnId.parse('trn_00000000000000000000000001'), step: 1, messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }], tools: [] };
const headers = { 'x-ratelimit-limit-requests': '100', 'x-ratelimit-remaining-requests': '9', 'x-ratelimit-reset-requests': '1m', authorization: 'private-header-canary', 'set-cookie': 'private-cookie-canary' };
const model = (fail = false) => ({ async doStream() { if (fail) throw Object.assign(new Error('limited'), { statusCode: 429, responseHeaders: headers }); return { response: { headers }, stream: new ReadableStream<LanguageModelV4StreamPart>({ start(controller) { controller.enqueue({ type: 'text-delta', id: 't', delta: 'hello' }); controller.enqueue({ type: 'finish', finishReason: { unified: 'stop', raw: 'stop' }, usage: { inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 1, text: 1, reasoning: 0 } } }); controller.close(); } }) }; } }) as unknown as LanguageModelV4;
async function drain(client: ProviderModelClient) { let text = ''; for await (const event of client.stream(request, new AbortController().signal)) if (event.type === 'text-delta') text += event.text; return text; }
it('captures only allowlisted capacity headers from the actual provider response before its answer', async () => {
  const seen: unknown[] = [];
  const client = new ProviderModelClient({ model: () => model(), onHeaders: value => { seen.push(value); } });
  expect(await drain(client)).toBe('hello');
  expect(seen).toEqual([{ 'x-ratelimit-limit-requests': '100', 'x-ratelimit-remaining-requests': '9', 'x-ratelimit-reset-requests': '1m' }]);
  expect(JSON.stringify(seen)).not.toContain('private-');
});
it('retains rate-window evidence on an actual failed provider attempt without turning it into usage', async () => {
  const seen: unknown[] = [], usage: unknown[] = [];
  const client = new ProviderModelClient({ model: () => model(true), onHeaders: value => { seen.push(value); }, onFinish: value => { usage.push(value); } });
  await expect(drain(client)).rejects.toThrow(); expect(seen).toHaveLength(1); expect(usage).toEqual([]);
});
it('does not fail a primary answer when optional headroom storage fails', async () => {
  const client = new ProviderModelClient({ model: () => model(), onHeaders: () => { throw new Error('optional store unavailable'); } });
  expect(await drain(client)).toBe('hello');
});
