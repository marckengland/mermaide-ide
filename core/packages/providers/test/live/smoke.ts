// Live provider smoke test (task 2.4b), for the nightly job: one real tool round trip per
// provider, with keys from the environment (CI secrets). Providers without a key are skipped,
// so this runs cleanly anywhere. It costs a few cents per provider per night.
//
//   node core/packages/providers/test/live/smoke.ts [--only openai,anthropic] [--out <dir>]
//
// MERMAIDE_SMOKE_MODEL_<PROVIDER> (for example MERMAIDE_SMOKE_MODEL_AZURE=azure/my-deployment)
// picks another model. With --out, each call's raw usage is written there, for refreshing the
// hand-written usage fixtures in test/fixtures/usage (task 2.5).
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { Catalog, readLayer, type CatalogLayer } from "@mermaide/catalog";
import { Egress } from "@mermaide/egress";
import type { ModelEvent, ModelRequest, ToolSpec } from "@mermaide/engine";
import { Keychain } from "@mermaide/keychain";
import { SessionId, TurnId, type HistoryMessage } from "@mermaide/protocol";
import { memoryBackend } from "../../../keychain/test/support/memory.ts";
import { ProviderDirectory, ProviderFactory, type UsageRecord } from "../../src/index.ts";

/** A cheap model with tool calls per provider. Local servers (Ollama, LM Studio) aren't in CI. */
export const SMOKE_MODELS: Readonly<Record<string, string>> = {
  openai: "openai/gpt-4o-mini",
  anthropic: "anthropic/claude-haiku-4-5",
  google: "google/gemini-2.5-flash-lite",
  deepseek: "deepseek/deepseek-flash",
  moonshot: "moonshot/kimi-k2.6",
  zai: "zai/glm-4.7-flash",
  xai: "xai/grok-4.20-0309-non-reasoning",
  mistral: "mistral/ministral-8b-latest",
  alibaba: "alibaba/qwen-flash",
  minimax: "minimax/MiniMax-M2.5",
  "amazon-bedrock": "amazon-bedrock/us.anthropic.claude-haiku-4-5-20251001-v1:0",
  azure: "azure/gpt-5-nano",
};

type Outcome = { readonly provider: string; readonly model: string } & ({ readonly status: "passed"; readonly detail: string } | { readonly status: "skipped"; readonly reason: string } | { readonly status: "failed"; readonly reason: string });

const echo: ToolSpec = { name: "echo", description: "Echo a piece of text back.", inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] } };

async function run(client: { stream(request: ModelRequest, signal: AbortSignal): AsyncIterable<ModelEvent> }, messages: HistoryMessage[], step: number): Promise<ModelEvent[]> {
  const request: ModelRequest = {
    sessionId: SessionId.parse("ses_00000000000000000000000099"),
    turnId: TurnId.parse("trn_00000000000000000000000099"),
    step,
    system: "You are the Mermaide provider smoke test. Follow the user's instruction exactly.",
    messages,
    tools: [echo],
  };
  const events: ModelEvent[] = [];
  for await (const event of client.stream(request, AbortSignal.timeout(120_000))) if (event.type !== "keepalive") events.push(event);
  return events;
}

async function smoke(options: { readonly factory: ProviderFactory; readonly provider: string; readonly model: string; readonly usage: UsageRecord[] }): Promise<Outcome> {
  const { factory, provider, model, usage } = options;
  const client = await factory.client(model);
  if (!client.ok) {
    if (client.error.kind === "no_credentials" || client.error.kind === "not_configured") return { provider, model, status: "skipped", reason: client.error.message };
    return { provider, model, status: "failed", reason: client.error.message };
  }
  const prompt: HistoryMessage = { role: "user", content: [{ type: "text", text: 'Call the echo tool once with the text "ping". Don\'t answer in prose.' }] };
  const first = await run(client.value, [prompt], 1);
  const call = first.find((event): event is Extract<ModelEvent, { type: "tool-call" }> => event.type === "tool-call");
  if (!call || call.name !== "echo") return { provider, model, status: "failed", reason: `no echo tool call (got ${JSON.stringify(first).slice(0, 300)})` };
  // The second call checks that this provider accepts our history format for a tool result.
  const second = await run(
    client.value,
    [prompt, { role: "assistant", content: [{ type: "tool-call", callId: call.callId, name: call.name, args: call.args }] }, { role: "user", content: [{ type: "tool-result", callId: call.callId, output: "ping", isError: false }] }],
    2,
  );
  if (!second.some((event) => event.type === "finish")) return { provider, model, status: "failed", reason: "the second call didn't finish" };
  const records = usage.filter((record) => record.model === model);
  const incomplete = records.filter((record) => record.incomplete);
  if (records.length < 2) return { provider, model, status: "failed", reason: `expected 2 usage records, got ${records.length}` };
  if (incomplete.length > 0) return { provider, model, status: "failed", reason: `usage incomplete: ${JSON.stringify(incomplete.map((record) => record.raw))}` };
  return { provider, model, status: "passed", detail: records.map((record) => `in ${record.input} cached ${record.cacheRead ?? "-"} out ${record.output}`).join("; ") };
}

export async function main(argv: readonly string[] = process.argv.slice(2), env: NodeJS.ProcessEnv = process.env): Promise<number> {
  const { values } = parseArgs({ args: [...argv], options: { only: { type: "string" }, out: { type: "string" }, catalog: { type: "string" } } });
  const root = join(dirname(fileURLToPath(import.meta.url)), "../../../../..");
  const bundled = readLayer(values.catalog ?? join(root, "catalog/dist/catalog.json"));
  if (!bundled) {
    console.error("No catalog/dist/catalog.json; run `npm run catalog:build` first.");
    return 1;
  }
  const wanted = values.only ? values.only.split(",") : Object.keys(SMOKE_MODELS);
  // An unset CI variable arrives as "", which means "use the default".
  const models = Object.fromEntries(wanted.map((provider) => [provider, env[`MERMAIDE_SMOKE_MODEL_${provider.toUpperCase().replaceAll("-", "_")}`] || SMOKE_MODELS[provider] || ""]));
  // Overridden models the catalog doesn't list (an Azure deployment name, say) go in a user layer.
  const extra: CatalogLayer = { version: 1, models: Object.fromEntries(Object.values(models).filter((id) => id && !bundled.models?.[id]).map((id) => [id, {}])) };
  const catalog = new Catalog({ bundled, user: extra });
  const dir = mkdtempSync(join(tmpdir(), "mermaide-smoke-"));
  const egress = new Egress({ auditLog: join(dir, "egress.jsonl") });
  const usage: UsageRecord[] = [];
  const keychain = new Keychain({ backend: memoryBackend() });
  const factory = new ProviderFactory({ catalog, keychain, egress, env, onUsage: (record) => usage.push(record) });
  const directory = await new ProviderDirectory({ catalog, keychain, egress, env }).list();
  const credentials = new Map(directory.ok ? directory.value.map((entry) => [entry.id, entry.credential]) : []);
  const outcomes: Outcome[] = [];
  try {
    for (const provider of wanted) {
      const model = models[provider] ?? "";
      if (!model) outcomes.push({ provider, model, status: "failed", reason: "no smoke model for this provider" });
      else if (!catalog.provider(provider)) outcomes.push({ provider, model, status: "failed", reason: "not in the catalog" });
      else if (credentials.get(provider) === "missing") outcomes.push({ provider, model, status: "skipped", reason: "no key in the environment" });
      else {
        try {
          outcomes.push(await smoke({ factory, provider, model, usage }));
        } catch (error) {
          outcomes.push({ provider, model, status: "failed", reason: error instanceof Error ? error.message : String(error) });
        }
      }
      const last = outcomes.at(-1);
      if (last) console.log(`${last.status.padEnd(7)} ${provider.padEnd(15)} ${model}  ${last.status === "passed" ? last.detail : last.reason}`);
    }
  } finally {
    await egress.close();
    rmSync(dir, { recursive: true, force: true });
  }
  if (values.out) {
    mkdirSync(values.out, { recursive: true });
    for (const record of usage) writeFileSync(join(values.out, `${record.provider}-step${record.step}.json`), `${JSON.stringify({ model: record.model, raw: record.raw, record }, null, 2)}\n`);
  }
  const count = (status: Outcome["status"]) => outcomes.filter((outcome) => outcome.status === status).length;
  console.log(`\n${count("passed")} passed, ${count("skipped")} skipped, ${count("failed")} failed`);
  return count("failed") > 0 ? 1 : 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) process.exitCode = await main();
