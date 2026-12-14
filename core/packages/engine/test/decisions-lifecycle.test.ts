import { afterEach, expect, it, vi } from "vitest";
import { decisionPoints } from "../src/decisions/registry.ts";
import { DecisionService } from "../src/decisions/service.ts";
import type { DecisionContext, DecisionLog, DecisionServiceOptions } from "../src/decisions/service.ts";

const input = { point: "task_role" as const, state: "Task", questions: { role: { type: "choice" as const, instructions: "Choose eligible role", criteria: { frontend: null, backend: null } } } };
const context = (): DecisionContext => ({ workspaceHash: "workspace", sessionId: "ses_00000000000000000000000001", turnId: "trn_00000000000000000000000001", messageId: "message", localOnly: false, signal: new AbortController().signal, fallback: { role: "backend" }, eligible: { role: ["frontend", "backend"] } });
const instances: DecisionService[] = [];
afterEach(() => { for (const service of instances.splice(0)) service.close(); vi.useRealTimers(); });
const reply = { model: "fixture/model", response: { answers: { role: { type: "choice", probabilities: { frontend: 1, backend: 0 } } } } };
function service(options: DecisionServiceOptions) { const value = new DecisionService(options); instances.push(value); return value; }

it("keeps all registered points off when no setting exists", async () => {
  const logs: DecisionLog[] = [];
  const s = service({ settings: () => undefined, redact: text => text, record: row => { logs.push(row); }, backend: () => { throw new Error("An off point must not obtain a backend"); } });
  for (const point of decisionPoints) expect(await s.decide({ ...input, point: point.id }, context())).toMatchObject({ mode: "off", reason: "off", prediction: null });
  expect(logs).toHaveLength(15);
});

it.each([{ timeout: undefined, boundary: 1000 }, { timeout: 50_000, boundary: 10_000 }])("enforces the default and maximum deadline ($boundary ms)", async ({ timeout, boundary }) => {
  vi.useFakeTimers();
  let signal: AbortSignal | undefined;
  const s = service({ settings: () => ({ mode: "on", ...(timeout === undefined ? {} : { timeoutMs: timeout }) }), redact: text => text, record: () => {}, backend: () => ({ id: "builtin", identity: "fixture", local: true, run: async (_request, ctx) => { signal = ctx.signal; return new Promise(() => {}); } }) });
  let settled = false;
  const pending = s.decide(input, context()).then(result => { settled = true; return result; });
  await vi.advanceTimersByTimeAsync(boundary - 1);
  expect(settled).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  expect(await pending).toMatchObject({ reason: "timeout", effective: { role: "backend" } });
  expect(signal?.aborted).toBe(true);
});

it("invalidates cached predictions when the model identity changes", async () => {
  let identity = "first", calls = 0;
  const s = service({ settings: () => ({ mode: "on" }), redact: text => text, record: () => {}, backend: () => ({ id: "builtin", identity, local: true, run: async () => { calls++; return reply; } }) });
  await s.decide(input, context());
  identity = "second";
  await s.decide(input, context());
  expect(calls).toBe(2);
});

it("bounds cached work and falls back instead of making unbounded calls", async () => {
  let calls = 0;
  const s = service({ settings: () => ({ mode: "on" }), redact: text => text, record: () => {}, backend: () => ({ id: "builtin", identity: "fixture", local: true, run: async () => { calls++; return reply; } }) });
  for (let i = 0; i < 64; i++) expect((await s.decide({ ...input, state: "Task " + i }, context())).acted).toBe(true);
  expect(await s.decide({ ...input, state: "Overflow" }, context())).toMatchObject({ reason: "capacity", acted: false, effective: { role: "backend" } });
  expect(calls).toBe(64);
});

it("aborts pending work when its turn is disposed", async () => {
  let received: AbortSignal | undefined;
  const s = service({ settings: () => ({ mode: "on" }), redact: text => text, record: () => {}, backend: () => ({ id: "builtin", identity: "fixture", local: true, run: async (_request, ctx) => { received = ctx.signal; return new Promise(() => {}); } }) });
  const ctx = context(), pending = s.decide(input, ctx);
  await Promise.resolve();
  s.disposeTurn(ctx);
  expect(await pending).toMatchObject({ reason: "cancelled", acted: false });
  expect(received?.aborted).toBe(true);
});

it("keeps compaction decisions in shadow even when on was requested", async () => {
  const s = service({ settings: () => ({ mode: "on" }), redact: text => text, record: () => {}, backend: () => ({ id: "builtin", identity: "fixture", local: true, run: async () => ({ model: "fixture", response: { answers: { keep: { type: "noul", noul: 0.01 } } } }) }) });
  const result = await s.decide({ point: "compaction_keep", state: { tool: "read", outputBytes: 1200 }, questions: { keep: { type: "yesno", instructions: "Keep the exchange?" } } }, { ...context(), fallback: { keep: true }, eligible: { keep: [true, false] } });
  expect(result).toMatchObject({ mode: "shadow", reason: "shadow", acted: false, effective: { keep: true } });
});

it("invalidates retained applications when their turn is disposed", async () => {
  let application: import("../src/decisions/types.ts").DecisionApplication | undefined;
  const service = new DecisionService({ settings: () => ({ mode: "on" }), redact: text => text, record: () => {}, backend: () => ({ id: "fixture", identity: "fixture", local: true, run: async () => ({ model: "fixture/model", response: { answers: { role: { type: "choice", probabilities: { frontend: 1, backend: 0 } } } } }) }) });
  const ctx = { workspaceHash: "workspace", sessionId: "session", turnId: "turn", messageId: null, localOnly: false, signal: new AbortController().signal, fallback: { role: "backend" }, eligible: { role: ["frontend", "backend"] }, capture: (value: import("../src/decisions/types.ts").DecisionApplication) => { application = value; } };
  try {
    await service.decide({ point: "task_role", state: "Task", questions: { role: { type: "choice", instructions: "Choose role", criteria: { frontend: null, backend: null } } } }, ctx);
    expect(application?.current()).toBeNull();
    service.disposeTurn(ctx);
    expect(application?.current()).toBe("cancelled");
  } finally { service.close(); }
});

it("owns auxiliary caches independently after primary disposal and releases sequential operations", async () => {
  const { createDecisionOperation } = await import("../src/decisions/advice.ts");
  const logs: DecisionLog[] = []; let calls = 0;
  const s = service({ settings: () => ({ mode: "on" }), redact: text => text, record: row => { logs.push(row); }, backend: () => ({ id: "builtin", identity: "fixture", local: true, run: async () => { calls++; return reply; } }) });
  const ctx = context(), { workspaceHash: _workspaceHash, localOnly: _localOnly, ...adviceContext } = ctx;
  const advisor: import("../src/decisions/advice.ts").DecisionAdvisor = (request, owner) => s.decide(request, { ...owner, workspaceHash: ctx.workspaceHash, localOnly: false });
  s.disposeTurn(ctx);
  const concurrent = createDecisionOperation(advisor, ctx.signal);
  expect((await concurrent.advise(input, adviceContext)).acted).toBe(true);
  for (let i = 0; i < 140; i++) {
    const operation = createDecisionOperation(advisor, ctx.signal);
    expect((await operation.advise(input, adviceContext)).acted).toBe(true);
    operation.close();
    expect(await operation.advise(input, adviceContext)).toMatchObject({ reason: "cancelled", acted: false });
  }
  expect((await concurrent.advise(input, adviceContext)).cached).toBe(true);
  concurrent.close();
  expect(calls).toBe(141);
  expect(logs.every(row => row.turnId === ctx.turnId && row.messageId === ctx.messageId)).toBe(true);
});

it("cancels and drains a scoped pending producer when the owner stops", async () => {
  const { createDecisionOperation } = await import("../src/decisions/advice.ts");
  let received: AbortSignal | undefined; const logs: DecisionLog[] = [];
  const s = service({ settings: () => ({ mode: "on" }), redact: text => text, record: row => { logs.push(row); }, backend: () => ({ id: "builtin", identity: "fixture", local: true, run: async (_request, owner) => { received = owner.signal; return new Promise(() => {}); } }) });
  const controller = new AbortController(), ctx = context();
  const operation = createDecisionOperation((request, owner) => s.decide(request, { ...owner, workspaceHash: ctx.workspaceHash, localOnly: false }), controller.signal);
  const pending = operation.advise(input, ctx);
  await Promise.resolve(); controller.abort();
  expect(await pending).toMatchObject({ reason: "cancelled", acted: false });
  expect(received?.aborted).toBe(true); expect(logs).toHaveLength(1); operation.close();
});

it("keeps workspace, session, and turn cache dimensions inside a reused auxiliary signal", async () => {
  const scope = new AbortController(); let calls = 0;
  const s = service({ settings: () => ({ mode: "on" }), redact: text => text, record: () => {}, backend: () => ({ id: "builtin", identity: "fixture", local: true, run: async () => { calls++; return reply; } }) });
  const ctx = { ...context(), cacheScope: scope.signal };
  for (const owner of [ctx, { ...ctx, workspaceHash: "other-workspace" }, { ...ctx, sessionId: "other-session" }, { ...ctx, turnId: "other-turn" }]) expect((await s.decide(input, owner)).cached).toBe(false);
  expect(calls).toBe(4); scope.abort();
  expect(await s.decide(input, ctx)).toMatchObject({ reason: "cancelled", acted: false }); expect(calls).toBe(4);
});

it("service shutdown cancels auxiliary work and writes its receipt before settling", async () => {
  const logs: DecisionLog[] = []; let received: AbortSignal | undefined;
  const s = service({ settings: () => ({ mode: "on" }), redact: text => text, record: row => { logs.push(row); }, backend: () => ({ id: "builtin", identity: "fixture", local: true, run: async (_request, ctx) => { received = ctx.signal; return new Promise(() => {}); } }) });
  const scope = new AbortController(), pending = s.decide(input, { ...context(), cacheScope: scope.signal });
  await Promise.resolve(); s.close();
  expect(await pending).toMatchObject({ reason: "cancelled", acted: false }); expect(received?.aborted).toBe(true); expect(logs).toHaveLength(1);
  scope.abort();
});

it("retains admitted scope cancellation when a synchronous receipt callback removes its cache", async () => {
  const scope = new AbortController(); let application: import("../src/decisions/types.ts").DecisionApplication | undefined, predicates = 0;
  const s = service({ settings: () => ({ mode: "on" }), redact: text => text, record: () => scope.abort(), backend: () => ({ id: "builtin", identity: "fixture", local: true, run: async () => reply }) });
  const ctx = { ...context(), cacheScope: scope.signal, isCurrent: () => { predicates++; return true; }, capture: (handle: import("../src/decisions/types.ts").DecisionApplication) => { application = handle; } };
  const result = await s.decide(input, ctx), beforeRetainedCheck = predicates;
  expect(result.acted).toBe(true); expect(ctx.signal.aborted).toBe(false); expect(scope.signal.aborted).toBe(true);
  expect(application?.current()).toBe("cancelled"); expect(predicates).toBe(beforeRetainedCheck);
});
