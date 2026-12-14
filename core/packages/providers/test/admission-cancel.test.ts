import type { LanguageModelV4 } from "@ai-sdk/provider";
import type { ModelRequest } from "@mermaide/engine";
import { SessionId, TurnId } from "@mermaide/protocol";
import { afterEach, expect, it, vi } from "vitest";
import { ProviderModelClient, type ProviderAdmission } from "../src/client.ts";

afterEach(() => vi.useRealTimers());
it("releases an admission that resolves after its waiting stream was closed", async () => {
  vi.useFakeTimers();
  let finish!: (lease: ProviderAdmission) => void;
  const closed = vi.fn(), dispatched = vi.fn();
  const network = vi.fn();
  const request: ModelRequest = { sessionId: SessionId.parse("ses_00000000000000000000000001"), turnId: TurnId.parse("trn_00000000000000000000000001"), step: 1, messages: [], tools: [] };
  const client = new ProviderModelClient({ model: () => ({ doStream: network }) as unknown as LanguageModelV4, prepare: () => new Promise(resolve => { finish = resolve; }) });
  const iterator = client.stream(request, new AbortController().signal)[Symbol.asyncIterator]();
  const pending = iterator.next();
  await vi.advanceTimersByTimeAsync(5000);
  expect((await pending).value).toEqual({ type: "keepalive" });
  await iterator.return?.();
  finish({ maxOutputTokens: 10, dispatched, finish: () => undefined, close: closed });
  await Promise.resolve();
  expect(closed).toHaveBeenCalledTimes(1);
  expect(dispatched).not.toHaveBeenCalled();
  expect(network).not.toHaveBeenCalled();
});
