// Usage normalization contract tests (task 2.5), replayed through undici's MockAgent: the real
// AI SDK provider parses each provider's streaming body, and our normalizer must produce the same
// `input = uncached input` meaning for every one.
//
// The fixtures are written from each provider's documented wire format, not recorded from live
// traffic; recording against live APIs (with keys from CI secrets) is part of task 2.4b.
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Catalog } from "@mermaide/catalog";
import { Egress } from "@mermaide/egress";
import { Keychain } from "@mermaide/keychain";
import { SessionId, TurnId } from "@mermaide/protocol";
import { MockAgent } from "undici";
import { afterEach, describe, expect, it } from "vitest";
import { memoryBackend } from "../../keychain/test/support/memory.ts";
import { ProviderFactory, toUsageRecord, type UsageRecord } from "../src/index.ts";

interface Fixture {
  readonly note: string;
  readonly provider: { readonly sdk: "openai-compatible" | "ollama" | "anthropic" | "openai" | "google"; readonly local?: boolean };
  readonly path: string;
  readonly body: string;
  readonly expect: Partial<UsageRecord>;
}

const dir = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "usage");
const fixtures = readdirSync(dir)
  .filter((name) => name.endsWith(".json"))
  .map((name) => ({ name: name.replace(/\.json$/, ""), fixture: JSON.parse(readFileSync(join(dir, name), "utf8")) as Fixture }));

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function replay(fixture: Fixture): Promise<UsageRecord[]> {
  const origin = "https://provider.test";
  const agent = new MockAgent();
  agent.disableNetConnect();
  const [pathname] = fixture.path.split("?");
  agent
    .get(origin)
    .intercept({ path: (path) => path.split("?")[0] === pathname, method: "POST" })
    .reply(200, fixture.body, { headers: { "content-type": "text/event-stream" } });
  const temp = mkdtempSync(join(tmpdir(), "mermaide-usage-"));
  cleanups.push(() => rmSync(temp, { recursive: true, force: true }));
  const egress = new Egress({ auditLog: join(temp, "egress.jsonl"), dispatcher: agent });
  cleanups.push(() => egress.close());
  const base = fixture.provider.sdk === "google" ? `${origin}/v1beta` : `${origin}/v1`;
  const records: UsageRecord[] = [];
  const factory = new ProviderFactory({
    catalog: new Catalog({ bundled: { version: 1, providers: { p: { ...fixture.provider, api: base, env: ["P_KEY"] } }, models: { "p/m": {} } } }),
    keychain: new Keychain({ backend: memoryBackend() }),
    egress,
    env: { P_KEY: "k" },
    onUsage: (record) => records.push(record),
  });
  const client = await factory.client("p/m");
  if (!client.ok) throw new Error(client.error.message);
  const request = { sessionId: SessionId.parse("ses_00000000000000000000000001"), turnId: TurnId.parse("trn_00000000000000000000000001"), step: 3, messages: [{ role: "user" as const, content: [{ type: "text" as const, text: "hi" }] }], tools: [] };
  for await (const _event of client.value.stream(request, new AbortController().signal)) {
    // Drain the stream.
  }
  agent.assertNoPendingInterceptors();
  return records;
}

describe("usage normalization per provider", () => {
  for (const { name, fixture } of fixtures) {
    it(`${name}: ${fixture.note}`, async () => {
      const records = await replay(fixture);
      expect(records).toHaveLength(1);
      expect(records[0]).toMatchObject({ model: "p/m", provider: "p", step: 3, turnId: "trn_00000000000000000000000001", ...fixture.expect });
      const record = records[0];
      if (record && !record.incomplete) expect(record.raw).not.toBeNull();
      expect(record?.latencyMs).toBeGreaterThanOrEqual(0);
      if (!("providerCostUsd" in fixture.expect)) expect(record?.providerCostUsd).toBeNull();
    });
  }
});

describe("toUsageRecord", () => {
  const request = { sessionId: SessionId.parse("ses_00000000000000000000000001"), turnId: TurnId.parse("trn_00000000000000000000000001"), step: 1 };
  const finish = (inputTokens: Record<string, number | undefined>, outputTokens: Record<string, number | undefined>) => ({
    usage: { inputTokens: { total: undefined, noCache: undefined, cacheRead: undefined, cacheWrite: undefined, ...inputTokens }, outputTokens: { total: undefined, text: undefined, reasoning: undefined, ...outputTokens } },
    finishReason: { unified: "stop" as const, raw: "stop" },
    providerMetadata: undefined,
    latencyMs: 12,
  });

  it("derives uncached input from the total when only the total is reported, and never goes negative", () => {
    expect(toUsageRecord({ model: "a/b", request, finish: finish({ total: 100, cacheRead: 30, cacheWrite: 20 }, { total: 5 }), at: new Date(0) })).toMatchObject({ input: 50, cacheRead: 30, cacheWrite: 20, output: 5 });
    expect(toUsageRecord({ model: "a/b", request, finish: finish({ total: 10, cacheRead: 30 }, { total: 5 }), at: new Date(0) }).input).toBe(0);
  });

  it("builds output from text plus reasoning when there's no total, and treats bad numbers as missing", () => {
    expect(toUsageRecord({ model: "a/b", request, finish: finish({ noCache: 1 }, { text: 4, reasoning: 6 }), at: new Date(0) })).toMatchObject({ output: 10, reasoning: 6, incomplete: false });
    expect(toUsageRecord({ model: "a/b", request, finish: finish({ noCache: -1 }, { total: Number.NaN }), at: new Date(0) })).toMatchObject({ input: null, output: null, incomplete: true });
    // A fractional count isn't a token count (and wouldn't fit telemetry.db's INTEGER columns).
    expect(toUsageRecord({ model: "a/b", request, finish: finish({ noCache: 1.5 }, { total: 2 }), at: new Date(0) })).toMatchObject({ input: null, output: 2, incomplete: true });
  });
});
