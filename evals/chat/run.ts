// Explicitly opt-in live checks. Synthetic prompts only; no repository context or credentials in reports.
import { mkdirSync, mkdtempSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { Catalog, readLayer } from "@mermaide/catalog";
import { Egress } from "@mermaide/egress";
import { Keychain } from "@mermaide/keychain";
import { PromptBuilder } from "@mermaide/engine";
import { ProviderFactory, type UsageRecord } from "@mermaide/providers";
import { priceCall, quoteBudgetCall } from "@mermaide/telemetry";
import { harness, tool, type Harness } from "../../core/packages/engine/test/support/scripted.ts";
import { memoryBackend } from "../../core/packages/keychain/test/support/memory.ts";
import { CHAT_CASES, checkChatReply, mermaidSources } from "./cases.ts";
import { replyRenderer } from "./render.ts";
import { liveCaseClient } from "./attempts.ts";
import { captureReply } from "./report.ts";

export const DEFAULT_CHAT_MODEL = "openai/gpt-6.1-sol";

export async function main(argv: string[] = process.argv.slice(2), env: NodeJS.ProcessEnv = process.env): Promise<number> {
  const { values } = parseArgs({ args: argv, options: { live: { type: "boolean", default: false }, model: { type: "string", multiple: true }, only: { type: "string" }, out: { type: "string" } } });
  if (!values.live) { console.error(`Live calls are off. Use --live, optionally --model ${DEFAULT_CHAT_MODEL} and --out /private/new-directory.`); return 2; }
  const models = [...new Set(values.model ?? [DEFAULT_CHAT_MODEL])];
  if (models.length < 1 || models.length > 2 || models.some(id => !/^openai\/[a-z0-9.-]+$/i.test(id))) throw new Error("Choose one or two OpenAI models.");
  const selected = values.only?.split(",");
  if (selected?.some(id => !CHAT_CASES.some(test => test.id === id))) throw new Error("Unknown chat case.");
  const tests = CHAT_CASES.filter(test => !selected || selected.includes(test.id));
  const root = path.resolve(import.meta.dirname, "../..");
  const bundled = readLayer(path.join(root, "catalog/dist/catalog.json"));
  if (!bundled) throw new Error("Build the catalog before live testing.");
  const catalog = new Catalog({ bundled });
  const provider = catalog.provider("openai");
  if (!provider || provider.sdk !== "openai" || new URL(provider.api ?? "https://api.openai.com/v1").origin !== "https://api.openai.com" || models.some(id => !catalog.model(id))) throw new Error("Live checks require the bundled official OpenAI endpoint and known models.");
  let key = env.OPENAI_API_KEY;
  if (!key) { const stored = await new Keychain().get("provider:openai"); if (stored.ok) key = stored.value; }
  if (!key) { console.error("OpenAI key not configured. Add it through Mermaide Models & Providers, or configure OPENAI_API_KEY. Never paste it in chat."); return 2; }
  const directory = values.out ? path.join(realpathSync(path.dirname(path.resolve(values.out))), path.basename(path.resolve(values.out))) : mkdtempSync(path.join(tmpdir(), "mermaide-live-chat-"));
  if (directory === root || directory.startsWith(root + path.sep)) throw new Error("Live reports must stay outside the repository.");
  if (values.out) mkdirSync(directory, { mode: 0o700 });
  const egress = new Egress({ auditLog: path.join(directory, "egress.jsonl") });
  const usage: UsageRecord[] = [];
  const factory = new ProviderFactory({ catalog, keychain: new Keychain({ backend: memoryBackend() }), egress, env: { OPENAI_API_KEY: key }, onUsage: row => { usage.push(row); } });
  const maximumCalls = models.length * tests.reduce((total, test) => total + (test.kind === "tool" ? 2 : 1), 0);
  let calls = 0, forecastUsd = 0;
  const results: Record<string, unknown>[] = [];
  let renderer: Awaited<ReturnType<typeof replyRenderer>> | undefined;
  let failed = false;
  const pricedUsage = (rows: UsageRecord[]) => rows.map(record => { const priced = priceCall({ catalog, usage: record, workspaceHash: null }); return { model: record.model, input: record.input, output: record.output, cacheRead: record.cacheRead, reasoning: record.reasoning, latencyMs: record.latencyMs, cost: priced.cost }; });
  const persist = (status: "running" | "passed" | "failed") => {
    const report = JSON.stringify({ version: 1, status, at: new Date().toISOString(), models, maximumCalls, calls, maxOutputTokens: 2048, forecastUsd, forecastCeilingUsd: 1, usage: pricedUsage(usage), callsWithoutUsage: Math.max(0, calls - usage.length), note: "Forecast ceiling is a dispatch estimate, not a provider billing guarantee. Costs use reported usage and catalog rates; incomplete costs remain explicit. Mechanical checks do not establish general model quality.", results }, null, 2);
    writeFileSync(path.join(directory, "report.tmp"), report + "\n", { mode: 0o600 });
    renameSync(path.join(directory, "report.tmp"), path.join(directory, "report.json"));
  };
  try {
    renderer = await replyRenderer(directory);
    runs: for (const model of models) {
      const client = await factory.client(model);
      if (!client.ok) { results.push({ model, status: "failed", reason: "Provider setup failed. Credential details omitted." }); failed = true; break; }
      for (const test of tests) {
        const before = usage.length; let caseCalls = 0, h: Harness;
        const wrapped = liveCaseClient({ client: client.value, toolCase: test.kind === "tool", completedEcho: (request, id) => h.store.toolCallsForTurn(request.turnId).some(row => row.providerCallId === id && row.name === "echo" && row.status === "completed" && !row.isError), beforeDispatch: bounded => {
          const quote = quoteBudgetCall({ catalog, model, request: bounded, outputs: [], at: new Date() });
          if (calls >= maximumCalls) throw new Error("Live request limit reached.");
          if (Buffer.byteLength(JSON.stringify({ system: bounded.system, messages: bounded.messages, tools: bounded.tools })) > 24000) throw new Error("Synthetic request exceeds its input-size bound.");
          if (quote.projectedUsd === null || forecastUsd + quote.projectedUsd > 1) throw new Error("The one-dollar forecast ceiling would be exceeded. This estimate is not a provider billing guarantee.");
          caseCalls++; calls++; forecastUsd += quote.projectedUsd;
          persist("running");
        } });
        const echo = tool({ name: "echo", effect: "read-only", description: "Return the supplied ping text.", inputSchema: { type: "object", properties: { text: { type: "string", const: "ping" } }, required: ["text"], additionalProperties: false }, run: async () => ({ output: "ping" }) });
        h = harness({ model: wrapped, tools: test.kind === "tool" ? [echo] : [], prompt: new PromptBuilder({ language: { override: "English" }, family: id => id ? catalog.model(id)?.provider : undefined }) });
        try {
          const updated = h.engine.updateSession(h.sessionId, { model, agent: "build", effort: "low" });
          if (!updated.ok) throw new Error("Could not select the evaluation model.");
          const submitted = h.engine.turns.submit(h.sessionId, { prompt: test.prompt });
          if (!submitted.ok) throw new Error("Could not submit the synthetic chat turn.");
          await h.engine.turns.whenIdle();
          const turn = h.store.getTurn(submitted.value.id);
          const assistantMessages = h.store.turnMessages(submitted.value.id).filter(message => message.role === "assistant").map(message => message.content.filter(part => part.type === "text").map(part => part.type === "text" ? part.text : "").join("")).filter(Boolean);
          const text = assistantMessages.at(-1) ?? "";
          const failures = checkChatReply(test, text);
          const toolCalls = h.store.toolCallsForTurn(submitted.value.id);
          if (turn?.state !== "completed") failures.push("Core did not complete the turn. Provider error details omitted.");
          if (test.kind === "tool" ? toolCalls.length !== 1 || toolCalls[0]?.name !== "echo" || toolCalls[0]?.status !== "completed" : toolCalls.length !== 0) failures.push("Unexpected tool activity.");
          const records = pricedUsage(usage.slice(before));
          if (records.length !== caseCalls) failures.push("A dispatched call has no usage record.");
          if (records.some(record => record.input === null || record.output === null)) failures.push("Provider token totals are incomplete.");
          await captureReply({ results, entry: { model, case: test.id, prompt: test.prompt, reply: text, assistantMessages, calls: caseCalls, usage: records, failures }, kind: test.kind, persist: () => persist("running"), render: () => renderer!.render(`${model.replace(/[^a-z0-9-]/gi, "_")}-${test.id}`, text, mermaidSources(text).length) });
          console.log(`${failures.length ? "failed" : "passed"} ${model} ${test.id}: ${caseCalls} call(s), ${failures.length} issue(s)`);
          failed ||= failures.length > 0;
          if (turn?.state !== "completed") break runs;
        } finally { await h.engine.close(); h.db.close(); }
      }
    }
  } catch {
    failed = true; results.push({ status: "failed", reason: "Evaluation stopped. Sensitive error details omitted." });
  } finally {
    try { await renderer?.close(); } catch { failed = true; }
    try { await egress.close(); } catch { failed = true; }
    persist(!failed && results.length === models.length * tests.length ? "passed" : "failed");
    console.log(`Private synthetic report: ${directory}`);
  }
  return failed || results.length !== models.length * tests.length ? 1 : 0;
}
if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  main().then(code => { process.exitCode = code; }, () => { console.error("Live chat check failed. Sensitive provider error details were not printed."); process.exitCode = 1; });
}
