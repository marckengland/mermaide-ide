import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeAll, expect, it } from "vitest";
import { initShellParser, PolicyEngine, Redactor } from "@mermaide/policy";
import { createPermissionReviewStore } from "@mermaide/storage";
import { PermissionReviewer, type PermissionReviewContext, type PermissionReviewerOptions } from "../src/permission-reviewer.ts";
import { harness, ScriptedModel, call, tool, toolCalls } from "./support/scripted.ts";

const closes: (() => Promise<void>)[] = [];
beforeAll(() => initShellParser());
afterEach(async () => { for (const close of closes.splice(0).reverse()) await close(); });
async function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "review-controller-")));
  mkdirSync(join(root, "src")); const file = join(root, "src/a.txt"); writeFileSync(file, "before");
  const policy = PolicyEngine.createSync({ workspace: root, home: join(root, "home"), userConfigDir: join(root, "home/.mermaide"), git: { defaultBranches: () => ["main"], currentBranch: () => "feature" }, layers: [{ source: "workspace", file: null, config: { version: 1, reviewer: { enabled: true, kinds: ["write"], maxDenials: 3 } } }] });
  const h = harness({ model: new ScriptedModel([[...Array.from({ length: 4 }, (_, index) => call(`call-${index}`, "write", { path: "src/a.txt", content: "after" })), toolCalls]]), tools: [tool({ name: "write", effect: "idempotent", run: async () => ({ output: "unused" }) })], policy: { decide: () => "ask" } });
  const submitted = h.engine.turns.submit(h.sessionId, { prompt: "Update the ordinary file." }); if (!submitted.ok) throw new Error(submitted.error.message);
  await h.engine.turns.whenIdle();
  closes.push(async () => { await h.engine.close(); h.db.close(); rmSync(root, { recursive: true, force: true }); });
  const store = createPermissionReviewStore(h.db), redactor = new Redactor();
  const contexts: PermissionReviewContext[] = h.store.toolCallsForTurn(submitted.value.id).map((entry) => ({ sessionId: h.sessionId, turnId: entry.turnId, toolCallId: entry.id, name: entry.name, args: entry.args, effect: entry.effect, actions: [{ kind: "read", target: "src/a.txt" }, { kind: "write", target: "src/a.txt" }], model: null, history: [{ role: "user", content: [{ type: "text", text: "Update the ordinary file." }] }] }));
  const create = (request: PermissionReviewerOptions["request"], options: Partial<PermissionReviewerOptions> = {}) => new PermissionReviewer({ policy, store, redact: (value) => redactor.redact(value).text, request, ...options });
  return { contexts, store, redactor, file, create };
}
const approve = async () => ({ decision: "approve" as const, reason: "Matches the user's edit.", model: "fake/review" });
const signal = () => new AbortController().signal;

it("binds approvals to files, arguments, context and runtime; audit receipts cannot replay", async () => {
  const h = await fixture(), reviewer = h.create(approve), input = h.contexts[0]!;
  expect(await reviewer.review(input, signal())).toMatchObject({ approved: true });
  expect(reviewer.approvalStatus(input)).toBe("valid");
  expect(reviewer.approvalStatus({ ...input, args: { path: "src/a.txt", content: "different" } })).toBe("stale");
  expect(reviewer.approvalStatus({ ...input, contextVersion: "new steer" })).toBe("stale");
  expect(h.create(approve).approvalStatus(input)).toBe("stale");
  writeFileSync(h.file, "changed externally"); expect(reviewer.approvalStatus(input)).toBe("stale");
  reviewer.consume(input.toolCallId); expect(reviewer.approvalStatus(input)).toBe("stale");
  expect(await reviewer.review(input, signal())).toMatchObject({ approved: false });
});

it("serializes concurrent asks and cannot race past the session denial limit", async () => {
  const h = await fixture(); let calls = 0, active = 0, maximum = 0;
  const reviewer = h.create(async () => { calls++; maximum = Math.max(maximum, ++active); await Promise.resolve(); active--; return { decision: "deny", reason: "Needs user confirmation.", model: "fake/review" }; });
  const decisions = await Promise.all(h.contexts.map((input) => reviewer.review(input, signal())));
  expect(decisions.every((entry) => !entry.approved)).toBe(true); expect(calls).toBe(3); expect(maximum).toBe(1);
  expect(h.store.state(h.contexts[0]!.sessionId)).toEqual({ denials: 3, disabled: true });
});

it("redacts multiline secrets before JSON escaping and sanitizes persisted model reasons", async () => {
  const h = await fixture(), secret = "fixture-secret-first-line\nfixture-secret-second-line";
  h.redactor.remember("review-canary", secret); let prompt = "";
  const reviewer = h.create(async (input) => { prompt = input.prompt; return { decision: "approve", reason: `Allowed ${secret}`, model: "fake/review" }; });
  const input = { ...h.contexts[0]!, history: [{ role: "user" as const, content: [{ type: "text" as const, text: `Context ${secret}` }] }] };
  expect(await reviewer.review(input, signal())).toMatchObject({ approved: true });
  expect(prompt).not.toContain("fixture-secret-first-line"); expect(prompt).not.toContain("fixture-secret-second-line");
  expect(h.store.receipt(input.toolCallId)?.reason).not.toContain("fixture-secret");
});

it("never sends a secret-bearing action to the reviewer", async () => {
  const h = await fixture(), secret = "fixture-known-sensitive-action-value"; h.redactor.remember("action-canary", secret); let calls = 0;
  const reviewer = h.create(async () => { calls++; return approve(); });
  expect(await reviewer.review({ ...h.contexts[0]!, args: { path: "src/a.txt", content: secret } }, signal())).toMatchObject({ approved: false });
  expect(calls).toBe(0);
});

it.each(["admission", "identity", "file"])("rejects %s changes during the model call", async (change) => {
  const h = await fixture(); let admitted = true, identity = "before";
  const reviewer = h.create(async () => { if (change === "admission") admitted = false; if (change === "identity") identity = "after"; if (change === "file") writeFileSync(h.file, "changed"); return approve(); }, { admitted: () => admitted, contextIdentity: () => identity });
  expect(await reviewer.review(h.contexts[0]!, signal())).toMatchObject({ approved: false });
  expect(h.store.receipt(h.contexts[0]!.toolCallId)?.decision).toBe("unavailable");
});

it("times out a provider that ignores cancellation without leaving authority", async () => {
  const h = await fixture(), reviewer = h.create(() => new Promise(() => undefined), { timeoutMs: 10 });
  expect(await reviewer.review(h.contexts[0]!, signal())).toMatchObject({ approved: false });
  expect(reviewer.approvalStatus(h.contexts[0]!)).not.toBe("valid");
  expect(h.store.receipt(h.contexts[0]!.toolCallId)?.decision).toBe("unavailable");
});

it("does not authorize a late response after caller cancellation", async () => {
  const h = await fixture(), abort = new AbortController(); let release: (() => void) | undefined;
  const reviewer = h.create(async () => { await new Promise<void>((resolve) => { release = resolve; }); return approve(); });
  const pending = reviewer.review(h.contexts[0]!, abort.signal);
  while (!release) await Promise.resolve(); abort.abort();
  expect(await pending).toMatchObject({ approved: false }); release(); await Promise.resolve(); await Promise.resolve();
  expect(reviewer.approvalStatus(h.contexts[0]!)).not.toBe("valid");
});
