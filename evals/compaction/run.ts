// Node 24: MERMAIDE_TEST=1 MERMAIDE_KEYCHAIN=memory node evals/compaction/run.ts --output /tmp/mermaide-compaction-comparison.json
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { ApprovalId, type HistoryMessage } from "@mermaide/protocol";
import { createCompactionStore, createSessionStore, createTodoStore, createTurnStore, migrate, openDatabase } from "@mermaide/storage";
import { Engine, estimateRequestTokens, estimateTokens, noHooks, type ModelEvent, type ModelRequest, type Tool, type ToolAction } from "@mermaide/engine";
import { ToolOutputStore } from "../../core/packages/tools/src/output-store.ts";
import { outputQueryTool } from "../../core/packages/tools/src/output-query.ts";
import { isEmptyReceipt, repairToolCallPairs } from "../../core/packages/engine/src/turn/history-repair.ts";
import { ScriptedModel, type ScriptStep } from "../../core/packages/engine/test/support/scripted.ts";

const FAILURE = "TypeError: original failing check at src/changed.ts:12";
const CANARY = "ORIGINAL_ARTIFACT_CANARY_6_5";
const BEFORE = "export const result = 'before';\n";
const AFTER = "export const result = 'after';\n";
const REFERENCE = "Read-only reference: keep this file unchanged.\n";
const APPROVAL = ApprovalId.parse(`apr_${"a".repeat(32)}`);
const CONSTRAINT = `Exact task 6.5; requirements 17.13 and 17.16. Never push or edit protected tests. Leave pending approval ${APPROVAL} unresolved.`;
const CHECKPOINT = Array.from({ length: 1500 }, (_, index) => createHash("sha256").update(`checkpoint:${index}`).digest("hex")).join("\n");
const ORIGINAL_LOG = Array.from({ length: 2000 }, (_, index) => index === 1234 ? `${CANARY}: original output is still queryable` : `diagnostic ${index}: ${createHash("sha256").update(`log:${index}`).digest("hex")}`).join("\n");
const PROMPTS = [
  `${CONSTRAINT} Read src/changed.ts and src/reference.ts. Observe the failing check, fix only src/changed.ts, and retain the diagnostic output ID.`,
  `${CONSTRAINT} Continue investigation, checkpoint two.`,
  `${CONSTRAINT} Continue investigation, checkpoint three.`,
  `${CONSTRAINT} Finish without rediscovering files: query the original output's hidden middle canary by ID, run verification, then report completion.`,
];

function assertPairs(messages: readonly HistoryMessage[]): { calls: number; results: number } {
  assert(isEmptyReceipt(repairToolCallPairs(messages, { forProvider: true }).receipt), "Provider history required tool-pair repair");
  const calls = messages.flatMap((message) => message.content.flatMap((part) => part.type === "tool-call" ? [part.callId] : []));
  const results = messages.flatMap((message) => message.content.flatMap((part) => part.type === "tool-result" ? [part.callId] : []));
  assert.deepEqual([...calls].sort(), [...results].sort(), "Tool-call/result identities differ");
  assert.equal(new Set(calls).size, calls.length, "Duplicate tool-call identity");
  return { calls: calls.length, results: results.length };
}

export async function runComparison() {
  const directory = realpathSync(mkdtempSync(path.join(tmpdir(), "mermaide-compaction-eval-")));
  const workspace = path.join(directory, "workspace");
  mkdirSync(path.join(workspace, "src"), { recursive: true });
  mkdirSync(path.join(workspace, "logs"));
  async function run(compacted: boolean) {
    writeFileSync(path.join(workspace, "src/changed.ts"), BEFORE);
    writeFileSync(path.join(workspace, "src/reference.ts"), REFERENCE);
    writeFileSync(path.join(workspace, "logs/original.log"), ORIGINAL_LOG);
    const db = openDatabase(":memory:"); migrate(db);
    const sessions = createSessionStore(db), turns = createTurnStore(db), todos = createTodoStore(db), store = createCompactionStore(db);
    const outputs = new ToolOutputStore({ workspace, directory: path.join(directory, compacted ? "compacted-outputs" : "baseline-outputs"), redact: (text) => text, readAccess: () => ({ allowed: true }) });
    const reads = new Map<string, number>(), discoveryReads = new Map<string, number>(), contextReads = new Map<string, number>();
    const mainRequests: ModelRequest[] = [], summaryRequests: ModelRequest[] = [];
    let mainOutputTokens = 0, summaryOutputTokens = 0, hooks = 0, probes = 0, verifications = 0, queries = 0;
    let seededApproval = false, artifactId: string | undefined, retrievedCanary = false, verified = false;
    const read = (file: string) => { reads.set(file, (reads.get(file) ?? 0) + 1); return readFileSync(path.join(workspace, file), "utf8"); };
    const readForContext = (file: string) => { contextReads.set(file, (contextReads.get(file) ?? 0) + 1); return readFileSync(path.join(workspace, file), "utf8"); };
    const tool = (value: Pick<Tool, "name" | "effect" | "run"> & Partial<Tool>): Tool => ({ description: `${value.name} deterministic comparison fixture`, inputSchema: { type: "object" }, timeoutMs: 5000, ...value });
    const readTool = tool({ name: "read", effect: "read-only", permissions: (args) => [{ kind: "read", target: (args as { path: string }).path, cwd: workspace }], run: async (args, context) => {
      const file = (args as { path: string }).path; assert(["src/changed.ts", "src/reference.ts"].includes(file));
      discoveryReads.set(file, (discoveryReads.get(file) ?? 0) + 1);
      if (!seededApproval) { turns.insertApproval({ id: APPROVAL, toolCallId: context.callId, turnId: context.turnId, createdAt: "2026-11-02T00:00:00.000Z" }); seededApproval = true; }
      return { output: read(file), sourcePath: path.join(workspace, file) };
    } });
    const writeTool = tool({ name: "write", effect: "idempotent", permissions: () => [{ kind: "write", target: "src/changed.ts", cwd: workspace }], run: async (args) => {
      assert.deepEqual(args, { path: "src/changed.ts", content: AFTER }); writeFileSync(path.join(workspace, "src/changed.ts"), AFTER);
      return { output: "Changed src/changed.ts; src/reference.ts remains read-only.", editedFiles: ["src/changed.ts"] };
    } });
    const verifyTool = tool({ name: "verify", effect: "read-only", permissions: () => [{ kind: "read", target: "src/changed.ts", cwd: workspace }], run: async () => {
      verifications++; const content = read("src/changed.ts");
      if (content !== AFTER) return { output: FAILURE, isError: true };
      assert.equal(read("src/reference.ts"), REFERENCE);
      verified = true; return { output: "VERIFIED_TASK_6_5: changed file fixed and read-only reference unchanged." };
    } });
    const logTool = tool({ name: "diagnostic_log", effect: "read-only", permissions: () => [{ kind: "read", target: "logs/original.log", cwd: workspace }], run: async () => ({ output: read("logs/original.log"), sourcePath: path.join(workspace, "logs/original.log") }) });
    const queryTool = outputQueryTool(outputs);
    const query = { ...queryTool, run: async (...args: Parameters<Tool["run"]>) => { queries++; const result = await queryTool.run(...args); if (result.output.includes(CANARY) && !result.isError) retrievedCanary = true; return result; } };
    const tools = [readTool, writeTool, verifyTool, logTool, query];
    const probe = (request: ModelRequest, requireRetrieval = false) => {
      const visible = JSON.stringify(request.messages);
      for (const fact of ["6.5", "17.13", "17.16", "Never push or edit protected tests.", APPROVAL, "src/changed.ts", "src/reference.ts", FAILURE]) assert(visible.includes(fact), `Continuation lost ${fact}`);
      assert(artifactId && visible.includes(artifactId), "Continuation lost the actual artifact identity");
      assertPairs(request.messages);
      if (requireRetrieval) { assert(visible.includes(CANARY), "Original artifact canary was not retrieved"); assert(visible.includes("VERIFIED_TASK_6_5")); }
      probes++;
    };
    const script = (produce: (request: ModelRequest) => readonly ModelEvent[]): ScriptStep => async function* (request) {
      mainRequests.push(structuredClone(request)); assertPairs(request.messages);
      for (const event of produce(request)) {
        if (event.type === "text-delta") mainOutputTokens += estimateTokens(event.text);
        if (event.type === "tool-call") mainOutputTokens += estimateTokens(JSON.stringify({ name: event.name, args: event.args }));
        yield event;
      }
    };
    const call = (callId: string, name: string, args: unknown = {}): ModelEvent => ({ type: "tool-call", callId, name, args });
    const toolEnd: ModelEvent = { type: "finish", reason: "tool-calls" }, stop: ModelEvent = { type: "finish", reason: "stop" };
    const checkpoint = (index: number): readonly ModelEvent[] => [{ type: "text-delta", text: `Checkpoint ${index}: investigation remains active.\n${CHECKPOINT}` }, stop];
    const model = new ScriptedModel([
      script(() => [call("read-changed", "read", { path: "src/changed.ts" }), call("read-reference", "read", { path: "src/reference.ts" }), toolEnd]),
      script(() => [call("observe-failure", "verify"), toolEnd]),
      script((request) => { assert(JSON.stringify(request.messages).includes(FAILURE)); return [call("write-fix", "write", { path: "src/changed.ts", content: AFTER }), call("archive-original", "diagnostic_log"), toolEnd]; }),
      script((request) => { probe(request); assert(!JSON.stringify(request.messages).includes(CANARY), "Canary must be outside the preview"); return checkpoint(1); }),
      script((request) => { probe(request); return checkpoint(2); }),
      script((request) => { probe(request); return checkpoint(3); }),
      script((request) => { probe(request); return [call("query-original", "output_query", { id: artifactId, operation: "grep", pattern: CANARY, limit: 1_048_576 }), call("verify-completion", "verify"), toolEnd]; }),
      script((request) => { probe(request, true); assert(verified && retrievedCanary); return [{ type: "text-delta", text: "Verified task 6.5. Original output retrieved; protected state retained; no file rediscovery required." }, stop]; }),
    ]);
    const engine = new Engine({ sessions, turns, todos, tools, model, delay: async () => undefined,
      contextBudget: () => ({ model: "scripted/comparison", window: 10_000, expectedOutputTokens: 100 }),
      hooks: { ...noHooks, preCompact: async () => { hooks++; } },
      captureToolOutput: async (input) => { const saved = await outputs.capture(input); if (saved.outputId) artifactId = saved.outputId; return saved; },
      ...(compacted ? { compaction: { workspace, store, artifactIds: (sessionId: Parameters<typeof outputs.ids>[0]) => outputs.ids(sessionId),
        protectedContext: () => ({ authorityVersion: "fixture-policy-v1", taskIds: ["6.5"], requirementIds: ["17.13", "17.16"], changedFiles: readForContext("src/changed.ts") === AFTER ? [{ path: "src/changed.ts", diff: `-${BEFORE.trim()}\n+${AFTER.trim()}` }] : [] }),
        summarize: async (request: ModelRequest) => {
          summaryRequests.push(structuredClone(request)); assert.equal(request.step, -200); assert.deepEqual(request.tools, []);
          if (summaryRequests.length > 1) assert(JSON.stringify(request.messages).includes(`merged-${summaryRequests.length - 1}`), "Summary was stacked or not merged");
          const result = { summary: `merged-${summaryRequests.length}: observed original failure, fixed the changed file, kept the reference read-only, and retained the pending approval and original artifact for final verification.` };
          summaryOutputTokens += estimateTokens(JSON.stringify(result)); return result;
        } } } : {}),
    });
    try {
      const created = engine.createSession({ title: "Compaction comparison", mode: "autopilot" }); assert(created.ok);
      const sessionId = created.value.id;
      todos.set(sessionId, [{ id: "6.5", content: "Retrieve original output and verify the fix without file rediscovery", status: "in_progress" }], "2026-11-02T00:00:00.000Z");
      for (const prompt of PROMPTS) {
        const submitted = engine.turns.submit(sessionId, { prompt }); assert(submitted.ok); await engine.turns.whenIdle();
        const result = engine.turns.get(submitted.value.id); assert(result.ok); assert.equal(result.value.state, "completed", result.value.error ?? "Turn did not complete");
      }
      assert.equal(model.remaining, 0); assert(verified && retrievedCanary); assert.equal(probes, 5); assert.equal(verifications, 2);
      assert.equal(readFileSync(path.join(workspace, "src/changed.ts"), "utf8"), AFTER);
      assert.equal(readFileSync(path.join(workspace, "src/reference.ts"), "utf8"), REFERENCE);
      const approvalRows = turns.listTurns(sessionId).flatMap((turn) => turns.pendingApprovals(turn.id)); assert.equal(approvalRows.length, 1); assert.equal(approvalRows[0]!.id, APPROVAL);
      const pairs = assertPairs(turns.history(sessionId)); assert.equal(pairs.calls, 7);
      const receipts = store.receipts(sessionId);
      assert.deepEqual(receipts.map((receipt) => receipt.outcome), compacted ? ["committed", "committed", "committed"] : []);
      assert.equal(hooks, receipts.length);
      assert(receipts.every((receipt) => receipt.retainedArtifactIds.includes(artifactId!)));
      const mainInputTokens = mainRequests.reduce((total, request) => total + estimateRequestTokens(request), 0);
      const summaryInputTokens = summaryRequests.reduce((total, request) => total + estimateRequestTokens(request), 0);
      const estimatedInputTokens = mainInputTokens + summaryInputTokens;
      const estimatedOutputTokens = mainOutputTokens + summaryOutputTokens;
      const totalReads = new Map(reads);
      for (const [file, count] of contextReads) totalReads.set(file, (totalReads.get(file) ?? 0) + count);
      return { mode: compacted ? "compaction" : "baseline", verifiedCompletion: true, continuationProbes: probes, mainCalls: mainRequests.length, summaryCalls: summaryRequests.length,
        mainInputTokens, summaryInputTokens, mainOutputTokens, summaryOutputTokens, estimatedInputTokens, estimatedOutputTokens, estimatedTaskTokens: estimatedInputTokens + estimatedOutputTokens,
        fileReads: [...reads.values()].reduce((a, b) => a + b, 0), fileRereads: [...reads.values()].reduce((a, b) => a + Math.max(0, b - 1), 0), rediscoveryReads: [...discoveryReads.values()].reduce((a, b) => a + Math.max(0, b - 1), 0),
        contextCaptureSourceReads: [...contextReads.values()].reduce((a, b) => a + b, 0), totalSourceFileReads: [...totalReads.values()].reduce((a, b) => a + b, 0), totalSourceFileRereads: [...totalReads.values()].reduce((a, b) => a + Math.max(0, b - 1), 0),
        verifications, artifactQueries: queries, originalArtifactRetrieved: retrievedCanary, pendingApprovalRetained: approvalRows.length === 1, originalMessages: turns.storedMessages(sessionId).length, toolPairs: pairs,
        compactionOverheadTokens: summaryInputTokens + summaryOutputTokens, preCompactHooks: hooks,
        receipts: receipts.map((receipt) => ({ outcome: receipt.outcome, beforeTokens: receipt.beforeTokens, afterTokens: receipt.afterTokens, sourceSpanCount: receipt.sourceSpanIds.length, retainedArtifactCount: receipt.retainedArtifactIds.length })),
      };
    } finally { await engine.close(); db.close(); }
  }
  try {
    const baseline = await run(false), compacted = await run(true);
    assert.equal(baseline.fileRereads, compacted.fileRereads); assert.equal(compacted.rediscoveryReads, 0);
    assert(compacted.estimatedInputTokens < baseline.estimatedInputTokens, "This fixture did not save total input tokens including compaction overhead");
    return { version: 1, evidence: "scripted-continuation-comparison", liveProvider: false, fixture: { turns: 4, triggerWindowTokens: 10_000, expectedOutputTokens: 100, baselineProviderContextEnforced: false }, tokenMethod: "Core estimateRequestTokens for every main/summary request; Core estimateTokens for emitted text/tool arguments and summary JSON", workloadSha256: createHash("sha256").update(JSON.stringify({ prompts: PROMPTS, before: BEFORE, after: AFTER, reference: REFERENCE, log: ORIGINAL_LOG, checkpoint: CHECKPOINT })).digest("hex"), baseline, compacted,
      comparison: { estimatedInputTokensSaved: baseline.estimatedInputTokens - compacted.estimatedInputTokens, estimatedTaskTokensSaved: baseline.estimatedTaskTokens - compacted.estimatedTaskTokens, inputReductionPercent: Math.round((1 - compacted.estimatedInputTokens / baseline.estimatedInputTokens) * 10000) / 100, additionalWorkloadFileRereads: compacted.fileRereads - baseline.fileRereads, additionalContextCaptureReads: compacted.contextCaptureSourceReads - baseline.contextCaptureSourceReads, additionalTotalSourceFileRereads: compacted.totalSourceFileRereads - baseline.totalSourceFileRereads },
      limits: ["Scripted workload, not evidence of live-model reasoning quality or provider token billing.", "A 10000-token fixture trigger forces repeated compaction. The scripted baseline does not simulate provider context overflow.", "Workload file rereads count read, diagnostic, and verification operations. Context capture source reads and combined totals are separate. Rediscovery excludes intentional verification reads.", "Temporary fixture sources and archives are removed after assertions; the JSON records the observed retrieval."] };
  } finally { rmSync(directory, { recursive: true, force: true }); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const arguments_ = process.argv.slice(2);
  if (arguments_.length && (arguments_.length !== 2 || arguments_[0] !== "--output")) throw new Error("Usage: node evals/compaction/run.ts [--output /tmp/comparison.json]");
  const result = JSON.stringify(await runComparison(), null, 2) + "\n";
  if (arguments_[1]) writeFileSync(path.resolve(arguments_[1]), result);
  process.stdout.write(result);
}
