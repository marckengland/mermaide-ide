import { expect, it } from "vitest";
import { companionCoreFetch } from "../src/companion-core-fetch.ts";

it("bounds local Core responses and refuses origin changes without leaking response bodies", async () => {
  const signal = new AbortController().signal, origin = "http://127.0.0.1:12345";
  const request = companionCoreFetch(origin, signal, async () => new Response('{"ok":true}'));
  expect(await (await request(origin + "/v1/session")).json()).toEqual({ ok: true });
  let called = 0;
  const forbidden = companionCoreFetch(origin, signal, async () => { called++; return new Response("secret"); });
  await expect(forbidden("https://outside.example")).rejects.toThrow(/unavailable/i); expect(called).toBe(0);
  const oversized = companionCoreFetch(origin, signal, async () => new Response(new ReadableStream({ start(controller) { controller.enqueue(new Uint8Array(65_537)); controller.close(); } })));
  await expect(oversized(origin + "/v1/session")).rejects.toThrow(/unavailable/i);
  const aborted = new AbortController(); aborted.abort();
  await expect(companionCoreFetch(origin, aborted.signal, fetch)(origin + "/v1/session")).rejects.toThrow(/unavailable/i);
});
