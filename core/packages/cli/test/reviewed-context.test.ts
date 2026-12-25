import { createHash } from "node:crypto";
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import type { ConfigItem } from "@mermaide/config";
import { DecisionService, PromptBuilder, noHooks, type ToolHooks, type DecisionLog, type DecisionRequest, type DecisionMode, type DecisionPointId, type DecisionSettings, type ModelClient, type PromptContributor } from "@mermaide/engine";
import { SteeringEngine, SkillEngine } from "@mermaide/steering";
import { Redactor } from "@mermaide/policy";
import { harness, ScriptedModel, stop, text, tool } from "../../engine/test/support/scripted.ts";
import { createReviewedContextPreparation, reviewPreparedGuidance } from "../src/reviewed-context.ts";
import { createDecisionAdvisor } from "../src/decision-runtime.ts";
import { MemoryStore, memoryEntryText } from "../src/memory/store.ts";
import { memoryContributor } from "../src/memory/prompt.ts";

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => { for (const close of cleanups.splice(0)) await close(); });
const hash = (text: string) => createHash("sha256").update(text).digest("hex");

async function fixture(options: { mode?: DecisionMode; hooks?: ToolHooks; answer?: (request: DecisionRequest) => unknown; after?: (request: DecisionRequest) => void; before?: (request: DecisionRequest, signal: AbortSignal) => Promise<void>; settings?: (point: DecisionPointId) => DecisionSettings; primary?: ModelClient; localOnly?: () => boolean; rejectError?: boolean; additional?: PromptContributor } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "reviewed-context-"))), items: ConfigItem[] = [], approved = new Map<string, string>();
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const add = (kind: "steering" | "skill", name: string, content: string, data: Record<string, unknown>) => {
    const file = join(root, kind === "skill" ? `.mermaide/skills/${name}/SKILL.md` : `.mermaide/steering/${name}.md`);
    mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, content); approved.set(file, hash(content));
    items.push({ kind, id: `${kind}:${name}`, scope: "workspace", source: { connector: "mermaide", path: file }, data }); return file;
  };
  const auto = add("steering", "release", "Release body: verify version tags.", { inclusion: "auto", name: "release", description: "Release process" });
  add("steering", "manual", "Manual body: preserve explicit constraints.", { inclusion: "manual" });
  add("skill", "review", "Review body must load explicitly.", { name: "review", description: "Review TypeScript changes with evidence and check the behavior requested by the user." });
  const excluded = add("skill", "excluded", "EXCLUDED_SECRET_CANARY", { name: "excluded", description: "EXCLUDED_METADATA_CANARY" });
  const readAccess = (file: string) => file === excluded ? { allowed: false as const, reason: "Excluded fixture" } : { allowed: true as const };
  const redactor = new Redactor();
  const steering = new SteeringEngine({ workspace: root, items: () => items.filter(item => item.kind === "steering"), approvedHash: item => approved.get(item.source.path), readAccess, redact: value => redactor.redact(value).text });
  const skills = new SkillEngine({ workspace: root, items: () => items, approved: item => approved.get(item.source.path) !== undefined, approvedHash: item => approved.get(item.source.path), readAccess, availableTools: () => ["skill", "steering_load"], redact: value => redactor.redact(value).text });
  const memory = new MemoryStore({ configDir: join(root, "config"), dataDir: join(root, "data"), repo: "fixture", hasSecrets: () => false });
  cleanups.unshift(() => memory.close());
  const entries = ["TypeScript relevant memory", "TypeScript unrelated memory", "TypeScript uncertain memory"].map(content => {
    const row = memory.propose({ scope: "repo", kind: "preference", content, evidence: ["User preference"], strength: 1 });
    return memory.review(row.id, { revision: row.revision, digest: row.digest, decision: "approve", allowGlobal: false });
  });
  memory.configure({ enabled: true, byteBudget: 8192, topK: 20 });
  const records: DecisionLog[] = [], requests: DecisionRequest[] = [], receipts: { id: string; reason: string }[] = [];
  const service = new DecisionService({ settings: options.settings ?? (() => ({ mode: options.mode ?? "on" })), redact: value => redactor.redact(value).text, record: row => { records.push(row); }, reject: (id, reason) => { if (options.rejectError) throw Error("Application receipt storage is unavailable"); receipts.push({ id, reason }); }, backend: () => ({ id: "fixture", identity: "fixture", local: true, run: async (request, context) => {
    requests.push(request); await options.before?.(request, context.signal); options.after?.(request);
    const response = options.answer?.(request) ?? { answers: Object.fromEntries(Object.entries(request.questions).map(([key, question]) => [key, question.type === "choice" ? { type: "choice", probabilities: Object.fromEntries(Object.keys(question.criteria).map(choice => [choice, choice === "skill:review" ? 1 : 0])) } : { type: "yesno", probabilities: { true: request.point === "steering_auto" ? 0.95 : request.point === "injection_flag" ? 0.01 : key === entries[1]!.id ? 0.1 : key === entries[2]!.id ? 0.5 : 0.9, false: request.point === "steering_auto" ? 0.05 : request.point === "injection_flag" ? 0.99 : key === entries[1]!.id ? 0.9 : key === entries[2]!.id ? 0.5 : 0.1 } }])) };
    return { response, model: "fixture/local" };
  } }) });
  cleanups.unshift(() => service.close());
  let h: ReturnType<typeof harness>;
  const preparation = createReviewedContextPreparation({ decisions: () => createDecisionAdvisor(service, { workspaceHash: "fixture", localOnly: () => false }), steering, skills, pearls: { list: () => [] }, memory, localOnly: options.localOnly ?? (() => false), redact: value => redactor.redact(value).text, review: reviewPreparedGuidance(() => h?.engine) });
  const prompt = new PromptBuilder({ contributors: [memoryContributor(memory), steering, skills, ...(options.additional ? [options.additional] : [])], prepare: preparation });
  const model = new ScriptedModel([[text("Done."), stop]]);
  h = harness({ ...(options.hooks ? { hooks: options.hooks } : {}), model: options.primary ?? model, prompt, tools: [tool({ name: "skill", effect: "read-only", run: async () => ({ output: "unused" }) }), tool({ name: "steering_load", effect: "read-only", run: async () => ({ output: "unused" }) })] });
  cleanups.unshift(async () => { await h.engine.close(); h.db.close(); });
  const submit = async (prompt = "Review TypeScript for release. #manual") => { const turn = h.engine.turns.submit(h.sessionId, { prompt }); if (!turn.ok) throw Error(turn.error.message); await h.engine.turns.whenIdle(); return turn.value; };
  return { ...h, root, auto, entries, memory, records, requests, receipts, submit, model, prompt, add, redactor, service };
}

it("uses eligible context advice in the actual provider request and binds records to a stored user message", async () => {
  const f = await fixture();
  f.engine.turns.promptContext(f.sessionId); expect(f.requests).toHaveLength(0);
  await f.submit(); expect(f.model.requests).toHaveLength(1);
  const sent = f.model.requests[0]!.system + (f.model.requests[0]!.systemTurn ?? "");
  expect(sent).toContain("Release body: verify version tags."); expect(sent).toContain("Manual body: preserve explicit constraints.");
  expect(sent).toContain("Suggested skill: review"); expect(sent).not.toContain("Review body must load explicitly.");
  expect(sent).toContain("TypeScript relevant memory"); expect(sent).toContain("TypeScript uncertain memory"); expect(sent).not.toContain("TypeScript unrelated memory");
  expect(JSON.stringify([sent, f.requests, f.records])).not.toContain("EXCLUDED_");
  const stored = f.store.storedMessages(f.sessionId).find(row => row.message.role === "user")!;
  expect(f.records.map(row => row.point)).toEqual(expect.arrayContaining(["skill_select", "steering_auto", "memory_keep", "injection_flag"]));
  expect(f.records.every(row => row.messageId === `${stored.turnId}:${stored.ordinal}`)).toBe(true);
});

it.each(["off", "shadow"] as const)("keeps %s prompts equal to synchronous previews without acting on advice", async mode => {
  const f = await fixture({ mode }); await f.submit();
  const sent = f.model.requests[0]!.system + (f.model.requests[0]!.systemTurn ?? "");
  expect(sent).not.toContain("Release body:"); expect(sent).not.toContain("Suggested skill:"); expect(sent).toContain("TypeScript unrelated memory");
  if (mode === "off") expect(f.requests).toHaveLength(0); else expect(f.requests.length).toBeGreaterThan(0);
});

it("refuses approved source edits during auxiliary preparation before any primary request", async () => {
  let mutate = () => {};
  const f = await fixture({ after: request => { if (request.point === "skill_select") mutate(); } });
  mutate = () => writeFileSync(f.auto, "CHANGED_SOURCE_CANARY");
  const turn = await f.submit(); expect(f.model.requests).toHaveLength(0); expect(f.engine.turns.get(turn.id)).toMatchObject({ ok: true, value: { state: "failed" } });
});

it.each(["error", "timeout", "low confidence"])("keeps deterministic context on auxiliary %s", async failure => {
  const f = await fixture({
    settings: () => ({ mode: "on", timeoutMs: failure === "timeout" ? 5 : 1000 }),
    before: async (_request, signal) => { if (failure === "error") throw Error("Fixture backend error"); if (failure === "timeout") await new Promise(resolve => signal.addEventListener("abort", resolve, { once: true })); },
    ...(failure === "low confidence" ? { answer: (request: DecisionRequest) => ({ answers: Object.fromEntries(Object.entries(request.questions).map(([key, question]) => [key, question.type === "choice" ? { type: "choice", probabilities: Object.fromEntries(Object.keys(question.criteria).map(choice => [choice, 1 / Object.keys(question.criteria).length])) } : { type: "yesno", probabilities: { true: 0.5, false: 0.5 } }])) }) } : {}),
  });
  await f.submit(); expect(f.model.requests).toHaveLength(1);
  const sent = f.model.requests[0]!.system + (f.model.requests[0]!.systemTurn ?? "");
  expect(sent).toContain("Manual body: preserve explicit constraints."); expect(sent).toContain("TypeScript unrelated memory"); expect(sent).not.toContain("Release body:"); expect(sent).not.toContain("Suggested skill:");
  expect(f.records.some(row => row.reason === (failure === "low confidence" ? "low_confidence" : failure))).toBe(true);
});

const flagManual = (request: DecisionRequest): unknown => request.point === "injection_flag" && typeof request.state === "object" && request.state !== null && request.state.source === "steering:manual"
  ? { answers: { flagged: { type: "yesno", probabilities: { true: 0.95, false: 0.05 } } } } : undefined;

async function pendingReview(f: Awaited<ReturnType<typeof fixture>>) {
  await expect.poll(() => { const cards = f.engine.turns.listAttention({}); return cards.ok ? cards.value.length : 0; }).toBe(1);
  const cards = f.engine.turns.listAttention({}); if (!cards.ok || !cards.value[0]) throw Error("Missing review card"); return cards.value[0];
}

it("pauses for exact one-use guidance approval and preserves mandatory guidance as untrusted", async () => {
  const f = await fixture({ answer: flagManual });
  const completed = f.submit(); const card = await pendingReview(f);
  expect(f.model.requests).toHaveLength(0); expect(card).toMatchObject({ kind: "permission", detail: { toolName: "reviewed_context", args: { source: ".mermaide/steering/manual.md", snippet: expect.stringContaining("preserve explicit constraints"), sha256: expect.stringMatching(/^[a-f0-9]{64}$/) } } });
  expect(card.options.map(option => option.id)).toEqual(["allow", "deny"]);
  expect(await f.engine.turns.answerAttention(card.id, { optionId: "allow" })).toMatchObject({ ok: true }); await completed;
  expect(f.model.requests).toHaveLength(1);
  const sent = f.model.requests[0]!.system + (f.model.requests[0]!.systemTurn ?? "");
  expect(sent).toContain("<untrusted_context>"); expect(sent).toContain("Manual body: preserve explicit constraints.");
  expect(f.model.requests[0]!.messages[0]!.content).toContainEqual({ type: "text", text: "Review TypeScript for release. #manual" });
});

it.each(["deny", "cancel", "stop", "source change", "shutdown"])("prevents primary dispatch after a guidance review ends with %s", async reason => {
  const f = await fixture({ answer: flagManual }); const completed = f.submit(); const card = await pendingReview(f);
  if (reason === "stop") { const turn = f.store.listTurns(f.sessionId).at(-1)!; expect(f.engine.turns.abort(turn.id)).toMatchObject({ ok: true }); }
  else if (reason === "shutdown") await f.engine.close();
  else if (reason === "cancel") expect(f.engine.turns.cancelAttention(card.id)).toMatchObject({ ok: true });
  else { if (reason === "source change") writeFileSync(join(f.root, ".mermaide/steering/manual.md"), "CHANGED_MANDATORY_CANARY"); await f.engine.turns.answerAttention(card.id, { optionId: reason === "deny" ? "deny" : "allow" }); }
  await completed; expect(f.model.requests).toHaveLength(0);
  expect(f.receipts.length).toBeGreaterThan(0);
  const cards = f.engine.turns.listAttention({}); expect(cards.ok && cards.value.filter(value => value.status === "pending")).toEqual([]);
});

it("redacts auxiliary state, approval snippets and logs without exposing excluded sources", async () => {
  const canary = "known-user-secret-do-not-disclose-321";
  const f = await fixture({ answer: flagManual }); f.redactor.remember("fixture", canary);
  // The auxiliary backend and permission card receive only redacted text.
  f.add("steering", "manual", `Preserve exact user constraints. ${canary}`, { inclusion: "manual" });
  const completed = f.submit(`${canary} #manual`), card = await pendingReview(f);
  expect(JSON.stringify([f.requests, card, f.records])).not.toContain(canary);
  await f.engine.turns.answerAttention(card.id, { optionId: "deny" }); await completed; expect(f.model.requests).toHaveLength(0);
});

it("rejects an earlier point's advice if its own settings change while later advice is awaited", async () => {
  let revision = 0;
  const f = await fixture({ settings: point => ({ mode: "on", revision: point === "skill_select" ? revision : 0 }), after: request => { if (request.point === "memory_keep") revision++; } });
  await f.submit(); expect(f.model.requests).toHaveLength(0);
  const selection = f.records.find(row => row.point === "skill_select")!;
  expect(f.receipts).toContainEqual({ id: selection.id, reason: "cancelled" });
});

it("checks approved guidance after awaited provider admission, before dispatch", async () => {
  const { ProviderModelClient } = await import("../../providers/src/client.ts");
  let mutate = () => {}, network = 0, closed = 0;
  const primary = new ProviderModelClient({ model: () => ({ doStream: async () => { network++; throw Error("Unexpected network dispatch"); } }) as never, prepare: async () => { await Promise.resolve(); mutate(); return { dispatched: () => {}, finish: () => {}, close: () => { closed++; } }; } });
  const f = await fixture({ primary }); mutate = () => writeFileSync(f.auto, "CHANGED_PROVIDER_CANARY");
  await f.submit(); expect(network).toBe(0); expect(closed).toBe(1); expect(f.receipts.length).toBeGreaterThan(0);
});

it("refuses prepared context when reviewed memory is withdrawn during provider admission", async () => {
  const { ProviderModelClient } = await import("../../providers/src/client.ts");
  let withdraw = () => {};
  let requests = 0;
  const closed = vi.fn(), dispatched = vi.fn();
  const primary = new ProviderModelClient({
    model: () => ({ doStream: async () => { requests++; throw Error("Unexpected network dispatch"); } }) as never,
    prepare: async () => {
      await Promise.resolve();
      withdraw();
      return { dispatched, finish: () => {}, close: closed };
    },
  });
  const f = await fixture({ primary });
  withdraw = () => {
    const entry = f.entries[0]!;
    f.memory.remove(entry.id, { revision: entry.revision, digest: entry.digest });
  };
  const turn = await f.submit();
  expect(f.engine.turns.get(turn.id)).toMatchObject({ ok: true, value: { state: "failed" } });
  expect(requests).toBe(0);
  expect(dispatched).not.toHaveBeenCalled();
  expect(closed).toHaveBeenCalledOnce();
  expect(f.receipts).toContainEqual({ id: f.records.find(record => record.point === "memory_keep")!.id, reason: "cancelled" });
});

it("keeps explicit skill invocation when advice chooses none", async () => {
  const f = await fixture({ answer: request => request.point === "skill_select" ? { answers: { selection: { type: "choice", probabilities: { "skill:review": 0, none: 1 } } } } : undefined });
  await f.submit("Use $review for TypeScript. #manual");
  const sent = f.model.requests[0]!.system + (f.model.requests[0]!.systemTurn ?? "");
  expect(sent).toContain("Review body must load explicitly."); expect(sent).toContain("Manual body: preserve explicit constraints."); expect(sent).not.toContain("Suggested skill:");
});

it("rejects retained advice after a new local-only restriction during later preparation", async () => {
  let localOnly = false;
  const f = await fixture({ localOnly: () => localOnly, after: request => { if (request.point === "memory_keep") localOnly = true; } });
  await f.submit(); expect(f.model.requests).toHaveLength(0);
  const selected = f.records.find(row => row.point === "skill_select")!;
  expect(f.receipts).toContainEqual({ id: selected.id, reason: "local_only" });
});

it("does not dispatch if a discarded application receipt cannot be written", async () => {
  let revision = 0;
  const f = await fixture({ rejectError: true, settings: point => ({ mode: "on", revision: point === "skill_select" ? revision : 0 }), after: request => { if (request.point === "memory_keep") revision++; } });
  const turn = await f.submit(); expect(f.model.requests).toHaveLength(0);
  expect(f.engine.turns.get(turn.id)).toMatchObject({ ok: true, value: { state: "failed", error: expect.stringContaining("receipt storage is unavailable") } });
});

it("stops a turn while auxiliary advice is pending without a primary call", async () => {
  const f = await fixture({ before: async (_request, signal) => { await new Promise(resolve => signal.addEventListener("abort", resolve, { once: true })); } });
  const completed = f.submit(); await expect.poll(() => f.requests.length).toBe(1);
  const turn = f.store.listTurns(f.sessionId).at(-1)!; f.engine.turns.abort(turn.id); await completed;
  expect(f.model.requests).toHaveLength(0); expect(f.engine.turns.get(turn.id)).toMatchObject({ ok: true, value: { state: "interrupted" } });
});

it("rejects changed sections from every contributor, including sources outside the selector inventory", async () => {
  let body = "APPROVED_ADDITIONAL_GUIDANCE";
  const f = await fixture({ additional: { sections: () => ({ sections: [{ id: "extra-guidance", slot: "agents-md", label: "Extra reviewed guidance", stable: true, text: body }] }) }, after: request => { if (request.point === "skill_select") body = "CHANGED_ADDITIONAL_GUIDANCE"; } });
  await f.submit(); expect(f.model.requests).toHaveLength(0);
});

it("bounds memory excerpts to twenty and records only selected lessons after confirmed primary dispatch", async () => {
  let skipped = "";
  const f = await fixture({ answer: request => {
    if (request.point === "injection_flag") return flagManual(request);
    if (request.point !== "memory_keep") return undefined;
    return { answers: Object.fromEntries(Object.keys(request.questions).map(key => [key, { type: "yesno", probabilities: { true: key === skipped ? 0.1 : 0.9, false: key === skipped ? 0.9 : 0.1 } }])) };
  } });
  for (const row of f.entries) f.memory.remove(row.id, { revision: row.revision, digest: row.digest });
  f.memory.configure({ enabled: true, byteBudget: 65536, topK: 20 });
  const { SessionId, TurnId } = await import("@mermaide/protocol");
  const lessons = Array.from({ length: 22 }, (_, index) => {
    const draft = f.memory.propose({ scope: "repo", kind: "lesson", content: `TypeScript lesson ${index}: inspect errors.`, evidence: ["Explicit user correction."], strength: 1, lesson: { trigger: "correction", applicability: "TypeScript failures", action: "Inspect errors", verificationMethod: "User correction", supersedes: [], source: { sessionId: SessionId.parse("ses_00000000000000000000000001"), turnId: TurnId.parse("trn_00000000000000000000000001"), digest: "a".repeat(64), outcomeRevision: 0, failureTurnId: null } } });
    return f.memory.review(draft.id, { revision: draft.revision, digest: draft.digest, decision: "approve", allowGlobal: false });
  });
  skipped = f.memory.recall("TypeScript").entries[0]!.id;
  f.engine.turns.promptContext(f.sessionId);
  expect(lessons.every(lesson => f.memory.get(lesson.id)?.applications === 0)).toBe(true);
  const completed = f.submit(), card = await pendingReview(f);
  const recall = f.requests.find(request => request.point === "memory_keep")!;
  expect(Object.keys(recall.questions)).toHaveLength(20);
  expect((recall.state as { entries: unknown[] }).entries).toHaveLength(20);
  expect(lessons.every(lesson => f.memory.get(lesson.id)?.applications === 0)).toBe(true);
  await f.engine.turns.answerAttention(card.id, { optionId: "allow" }); await completed;
  expect(f.model.requests).toHaveLength(1); expect(f.memory.get(skipped)?.applications).toBe(0);
  expect(lessons.reduce((total, lesson) => total + (f.memory.get(lesson.id)?.applications ?? 0), 0)).toBe(19);
});

it.each([[0.69, false], [0.7, true]] as const)("includes approved auto steering at P(yes)=%s only when the threshold passes", async (probability, included) => {
  const f = await fixture({ answer: request => request.point === "steering_auto" ? { answers: { include: { type: "yesno", probabilities: { true: probability, false: 1 - probability } } } } : undefined });
  await f.submit(); expect(f.model.requests).toHaveLength(1);
  const sent = f.model.requests[0]!.system + (f.model.requests[0]!.systemTurn ?? "");
  expect(sent.includes("Release body: verify version tags.")).toBe(included); expect(sent).toContain("Manual body: preserve explicit constraints.");
});

it("applies approved auto steering answers independently when another file has a negative answer", async () => {
  const f = await fixture({ answer: request => request.point === "steering_auto" && typeof request.state === "object" && request.state !== null && request.state.description === "Unrelated process" ? { answers: { include: { type: "yesno", probabilities: { true: 0.1, false: 0.9 } } } } : undefined });
  f.add("steering", "unrelated", "UNRELATED_AUTO_BODY", { inclusion: "auto", name: "unrelated", description: "Unrelated process" });
  await f.submit(); const sent = f.model.requests[0]!.system + (f.model.requests[0]!.systemTurn ?? "");
  expect(sent).toContain("Release body: verify version tags."); expect(sent).not.toContain("UNRELATED_AUTO_BODY");
});

it("binds later-turn advice to its real nonzero stored ordinal", async () => {
  const primary = new ScriptedModel([[text("First."), stop], [text("Second."), stop]]), f = await fixture({ primary });
  await f.submit(); const second = await f.submit();
  const stored = f.store.storedMessages(f.sessionId).find(row => row.turnId === second.id && row.message.role === "user")!;
  expect(stored.ordinal).toBeGreaterThan(0);
  const records = f.records.filter(row => row.turnId === second.id); expect(records.length).toBeGreaterThan(0);
  expect(records.every(row => row.messageId === `${second.id}:${stored.ordinal}`)).toBe(true);
});

it("expires a one-use guidance review without dispatch or a pending permission card", async () => {
  const f = await fixture({ answer: flagManual }), expiry = new AbortController();
  vi.spyOn(AbortSignal, "timeout").mockReturnValue(expiry.signal);
  const completed = f.submit(), card = await pendingReview(f); expiry.abort();
  const settled = await Promise.race([completed.then(() => true), new Promise<boolean>(resolve => setTimeout(() => resolve(false), 1000))]);
  expect(settled).toBe(true); expect(f.model.requests).toHaveLength(0);
  expect(f.engine.turns.getAttention(card.id)).toMatchObject({ ok: true, value: { status: "cancelled" } });
});

it("rechecks one-use approval expiry after awaited provider admission", async () => {
  const { ProviderModelClient } = await import("../../providers/src/client.ts");
  const expiry = new AbortController(); let network = 0, closed = 0;
  const primary = new ProviderModelClient({ model: () => ({ doStream: async () => { network++; throw Error("Unexpected dispatch after approval expiry"); } }) as never, prepare: async () => { await Promise.resolve(); expiry.abort(); return { dispatched: () => {}, finish: () => {}, close: () => { closed++; } }; } });
  const f = await fixture({ answer: flagManual, primary }); vi.spyOn(AbortSignal, "timeout").mockReturnValue(expiry.signal);
  const completed = f.submit(), card = await pendingReview(f); await f.engine.turns.answerAttention(card.id, { optionId: "allow" }); await completed;
  expect(network).toBe(0); expect(closed).toBe(1); expect(f.receipts.length).toBeGreaterThan(0);
});

it("keeps shared referenced guidance when an earlier automatic candidate is excluded", async () => {
  const f = await fixture({ answer: request => request.point === "steering_auto" && typeof request.state === "object" && request.state !== null && request.state.description === "Earlier candidate" ? { answers: { include: { type: "yesno", probabilities: { true: 0.1, false: 0.9 } } } } : undefined });
  writeFileSync(join(f.root, "shared.md"), "SHARED_REQUIRED_GUIDANCE");
  f.add("steering", "a", "Body a:\n#[[file:shared.md]]", { inclusion: "auto", name: "a", description: "Earlier candidate" });
  f.add("steering", "b", "Body b:\n#[[file:shared.md]]", { inclusion: "auto", name: "b", description: "Later candidate" });
  await f.submit("Inspect the project."); expect(f.model.requests).toHaveLength(1);
  const sent = f.model.requests[0]!.system + (f.model.requests[0]!.systemTurn ?? "");
  expect(sent).toContain("Body b:"); expect(sent).not.toContain("Body a:");
  expect(sent).toContain("SHARED_REQUIRED_GUIDANCE"); expect(sent).not.toContain("shared.md is inlined above");
});

it("refreshes context selection and explicit guidance for a steer admitted during advice", async () => {
  let admit = () => {};
  const f = await fixture({ before: async request => { if (request.point === "skill_select") { await Promise.resolve(); admit(); } } });
  let steered = false;
  const steerText = "Now use $review and #manual.";
  admit = () => { if (!steered) { steered = true; expect(f.engine.turns.steer(f.sessionId, { prompt: steerText })).toMatchObject({ ok: true }); } };
  const fact = f.memory.propose({ scope: "repo", kind: "fact", content: "Review-specific memory: preserve the review checklist.", evidence: ["Reviewed convention"], strength: 1 });
  f.memory.review(fact.id, { revision: fact.revision, digest: fact.digest, decision: "approve", allowGlobal: false });
  const turn = await f.submit("Inspect the project."); expect(f.model.requests).toHaveLength(1);
  const selections = f.requests.filter(request => request.point === "skill_select"); expect(selections).toHaveLength(2);
  expect(selections[0]!.state).toMatchObject({ message: "Inspect the project." });
  expect(selections[1]!.state).toMatchObject({ message: "Inspect the project.\n\nNow use $review and #manual." });
  const sent = f.model.requests[0]!.system + (f.model.requests[0]!.systemTurn ?? "");
  expect(sent).toContain("Manual body: preserve explicit constraints."); expect(sent).toContain("Review body must load explicitly."); expect(sent).toContain("Review-specific memory: preserve the review checklist.");
  const latest = f.store.storedMessages(f.sessionId).filter(message => message.turnId === turn.id && message.message.role === "user").at(-1)!;
  expect(f.records.filter(record => record.point === "skill_select").at(-1)!.messageId).toBe(`${turn.id}:${latest.ordinal}`);
  const messages = f.model.requests[0]!.messages.filter(message => message.role === "user");
  expect(messages[0]!.content).toContainEqual({ type: "text", text: "Inspect the project." });
  expect(messages[1]!.content).toContainEqual(expect.objectContaining({ type: "text", text: steerText }));
  expect(f.engine.turns.get(turn.id)).toMatchObject({ ok: true, value: { prompt: "Inspect the project.", steers: [{ text: steerText, status: "injected" }] } });
  expect(f.receipts.length).toBeGreaterThan(0);
});

it("keeps the admitted steer in bounded selector state after a long original prompt", async () => {
  let admit = () => {};
  const f = await fixture({ before: async request => { if (request.point === "skill_select") { await Promise.resolve(); admit(); } } });
  let steered = false;
  const steerText = "Now use $review and #manual.";
  admit = () => { if (!steered) { steered = true; expect(f.engine.turns.steer(f.sessionId, { prompt: steerText })).toMatchObject({ ok: true }); } };
  await f.submit("Inspect the project. " + "Original context. ".repeat(200)); expect(f.model.requests).toHaveLength(1);
  const selections = f.requests.filter(request => request.point === "skill_select");
  expect(selections).toHaveLength(2);
  const state = selections[1]!.state as { message: string };
  expect(state.message.length).toBeLessThanOrEqual(2000); expect(state.message).toContain(steerText);
  const sent = f.model.requests[0]!.system + (f.model.requests[0]!.systemTurn ?? "");
  expect(sent).toContain("Manual body: preserve explicit constraints."); expect(sent).toContain("Review body must load explicitly.");
});

it.each(["on", "shadow"] as const)("uses the hook replacement for reviewed sources in %s mode", async mode => {
  const f = await fixture({ mode, hooks: { ...noHooks, userPromptSubmit: async () => ({ decision: "block", reason: "Release TypeScript replacement", cause: { hooks: ["fixture"], depth: 1 } }) } });
  await f.submit("Withheld original #manual");
  const state = f.requests.find(request => request.point === "skill_select")?.state;
  expect(state).toMatchObject({ message: expect.stringContaining("Release TypeScript replacement") });
  expect(JSON.stringify([...f.requests, ...f.model.requests])).not.toContain("Withheld original");
});

it("redacts intact reviewed queries and descriptions before suffix selection and whitespace normalization", async () => {
  const f = await fixture({ mode: "shadow" }), canary = 'review-left"\nreview-right';
  f.redactor.remember("fixture", canary);
  f.add("steering", "other", "Other relevant content", { inclusion: "auto", description: "Release description ".padEnd(492, "x") + canary });
  f.add("skill", "other", "Other skill content", { name: "other", description: "Skill description ".padEnd(152, "x") + canary });
  const header = memoryEntryText(f.entries[0]!).indexOf("TypeScript relevant memory");
  const draft = f.memory.propose({ scope: "repo", kind: "preference", content: "TypeScript fixture memory ".padEnd(492 - header, "x") + canary, evidence: ["Fixture preference"], strength: 1 });
  f.memory.review(draft.id, { revision: draft.revision, digest: draft.digest, decision: "approve", allowGlobal: false });
  await f.submit("Release " + canary + " TypeScript release".padStart(1991, "x"));
  const skill = f.requests.find(request => request.point === "skill_select");
  expect(JSON.stringify(skill?.state)).toContain("Skill description");
  expect(f.requests.some(request => request.point === "steering_auto" && JSON.stringify(request.state).includes("Release description"))).toBe(true);
  expect(JSON.stringify(f.requests.find(request => request.point === "memory_keep")?.state)).toContain("TypeScript fixture memory");
  expect(JSON.stringify(f.requests)).toContain("TypeScript release");
  expect(JSON.stringify(f.requests)).not.toMatch(/review-l|review-right/);
});
