import { expect, it } from "vitest";
import { Catalog } from "@mermaide/catalog";
import { LocalRuntime } from "../src/local-runtime.ts";
const catalog = () => new Catalog({ bundled: { version: 1, providers: { ollama: { sdk: "ollama", api: "http://127.0.0.1:11434/v1", local: true } }, models: {} } });
it("refuses redirect responses without following them or exposing a local credential", async () => {
  const seen: string[] = [], c = catalog();
  const runtime = new LocalRuntime({ catalog: c, secret: async () => "local-only-canary", fetch: async (url, init) => { seen.push(String(url)); expect(init.redirect).toBe("manual"); return new Response(null, { status: 302, headers: { location: "https://forbidden.example" } }); } });
  await expect(runtime.request("ollama", runtime.provider("ollama").identity, "/api/version", undefined, new AbortController().signal)).rejects.toThrow("Local runtime request failed");
  expect(seen).toEqual(["http://127.0.0.1:11434/api/version"]);
});
it("cancels oversized local responses while streaming", async () => {
  let cancelled = false;
  const runtime = new LocalRuntime({ catalog: catalog(), secret: async () => undefined, fetch: async () => new Response(new ReadableStream({ start(controller) { controller.enqueue(new Uint8Array(2 * 1024 ** 2 + 1)); }, cancel() { cancelled = true; } })) });
  await expect(runtime.request("ollama", runtime.provider("ollama").identity, "/api/version", undefined, new AbortController().signal)).rejects.toThrow("exceeds the limit"); expect(cancelled).toBe(true);
});
it("aborts a pending response read and releases its reader", async () => {
  let streamController: ReadableStreamDefaultController<Uint8Array> | undefined, cancelled = false;
  const signal = new AbortController();
  const runtime = new LocalRuntime({ catalog: catalog(), secret: async () => undefined, fetch: async () => new Response(new ReadableStream<Uint8Array>({ start(controller) { streamController = controller; }, cancel() { cancelled = true; } })) });
  const pending = runtime.request("ollama", runtime.provider("ollama").identity, "/api/version", undefined, signal.signal).then(() => "resolved", () => "rejected");
  await new Promise(resolve => setTimeout(resolve, 0)); signal.abort();
  try { expect(await Promise.race([pending, new Promise(resolve => setTimeout(() => resolve("still pending"), 30))])).toBe("rejected"); expect(cancelled).toBe(true); }
  finally { try { streamController?.close(); } catch {} await pending; }
});
