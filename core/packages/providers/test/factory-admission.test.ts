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
import type { UsageRecord } from "../src/usage.ts";

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });

it("guards primary and auxiliary calls through the real SDK and links normalized usage receipts", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mermaide-factory-budget-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const bodies: Record<string, unknown>[] = [];
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += String(chunk);
    bodies.push(JSON.parse(body) as Record<string, unknown>);
    const chunk = (delta: unknown, finish: string | null = null) => ({ id: "c", object: "chat.completion.chunk", created: 1, model: "model", choices: [{ index: 0, delta, finish_reason: finish }] });
    const parts = [chunk({ content: "hello" }), chunk({}, "stop"), { id: "c", object: "chat.completion.chunk", created: 1, model: "model", choices: [], usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12, prompt_tokens_details: { cached_tokens: 0 } } }];
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    for (const part of parts) res.write("data: " + JSON.stringify(part) + "\n\n");
    res.end("data: [DONE]\n\n");
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("No fake provider port");
  const egress = new Egress({ auditLog: join(dir, "egress.jsonl") });
  cleanups.push(() => egress.close());
  const catalog = new Catalog({ bundled: { version: 1, providers: { ollama: { sdk: "ollama", local: true, api: `http://127.0.0.1:${address.port}/v1` } }, models: { "ollama/model": { maxOutput: 1024 } } } });
  const steps: number[] = [], settled: { record: UsageRecord; receipt: string | null }[] = [], closed: number[] = [];
  let sequence = 0;
  const factory = new ProviderFactory({ catalog, keychain: new Keychain({ backend: memoryBackend() }), egress, env: {}, onUsage: () => "llm-receipt-" + sequence,
    admit: async ({ model, request }) => {
      expect(model).toBe("ollama/model");
      steps.push(request.step);
      const id = ++sequence;
      return { maxOutputTokens: 32, dispatched: () => undefined, finish: (record, receipt) => settled.push({ record, receipt }), close: () => { closed.push(id); } };
    },
  });
  const result = await factory.client("ollama/model");
  if (!result.ok) throw new Error(result.error.message);
  expect(steps).toHaveLength(0);
  for (const step of [1, -7]) {
    for await (const _ of result.value.stream({ sessionId: SessionId.parse("ses_00000000000000000000000001"), turnId: TurnId.parse("trn_00000000000000000000000001"), step, messages: [{ role: "user", content: [{ type: "text", text: "hello" }] }], tools: [] }, new AbortController().signal)) { /* real SDK stream */ }
  }
  expect(steps).toEqual([1, -7]);
  expect(bodies).toHaveLength(2);
  expect(bodies.every(body => body.max_tokens === 32)).toBe(true);
  expect(settled.map(value => value.receipt)).toEqual(["llm-receipt-1", "llm-receipt-2"]);
  expect(settled[0]?.record).toMatchObject({ input: 10, output: 2, cacheRead: 0, model: "ollama/model" });
  expect(closed).toEqual([1, 2]);
});
