import { BudgetReport, Session, Turn, UsageReport, type EventEnvelope } from "@mermaide/protocol";
import { afterEach, expect, it } from "vitest";
import { startCore, until, type Cleanup } from "./support/live-core.ts";

const cleanups: Cleanup[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

it("uses separate role chains, accounts for a failed editor attempt and rolls child costs into the parent", async () => {
  const handoff = "Read the plan and report what should change; preserve the user's restrictions.";
  const core = await startCore(cleanups, { replies: [
    { pieces: [], toolCalls: [{ id: "handoff", name: "task", args: { description: "Editor handoff", prompt: handoff, agent: "editor" } }], pauseMs: 1 },
    { pieces: [], pauseMs: 1 },
    { pieces: ["Editor report."], pauseMs: 1 },
    { pieces: ["Architect report."], pauseMs: 1 },
  ], models: api => `version: 1
providers:
  fake: { sdk: openai-compatible, api: "${api}", env: [FAKE_API_KEY] }
models:
  fake/default: { contextWindow: 200000, maxOutput: 100, price: { input: 1, output: 2 } }
  fake/architect: { contextWindow: 200000, maxOutput: 100, price: { input: 1, output: 2 } }
  fake/editor: { contextWindow: 200000, maxOutput: 100, price: { input: 1, output: 2 } }
  fake/editor-backup: { contextWindow: 200000, maxOutput: 100, price: { input: 1, output: 2 } }
roles:
  default: [fake/default]
  architect: [fake/architect]
  editor: [fake/editor, fake/editor-backup]
` });
  const created = await core.bridge.call("createSession", { body: { title: "Architect runtime", mode: "autopilot", agent: "architect" } });
  if (!created.ok) throw new Error(created.error.message);
  const session = Session.parse(created.value);
  const limit = await core.bridge.call("putBudget", { body: { scope: "session", scopeRef: session.id, limitUsd: 1 } });
  expect(limit.ok).toBe(true);
  let ended = false;
  const events: EventEnvelope[] = [];
  core.bridge.onEvent(event => {
    events.push(event);
    if (event.type === "turn.state" && typeof event.data === "object" && event.data !== null && "sessionId" in event.data && event.data.sessionId === session.id && "to" in event.data && event.data.to === "completed") ended = true;
  });
  const started = await core.bridge.call("createTurn", { params: { id: session.id }, body: { prompt: "Parent-only context: inspect the change and use the editor." } });
  if (!started.ok) throw new Error(started.error.message);
  const turn = Turn.parse(started.value);
  await until(() => ended, "the architect and editor to finish");
  expect(core.bodies.map(body => (body as { model: string }).model)).toEqual(["architect", "editor", "editor-backup", "architect"]);
  expect(JSON.stringify((core.bodies[1] as { messages: unknown }).messages)).toContain(handoff);
  expect(JSON.stringify((core.bodies[1] as { messages: unknown }).messages)).not.toContain("Parent-only context");
  const report = await core.bridge.call("getBudgets", {});
  if (!report.ok) throw new Error(report.error.message);
  expect(BudgetReport.parse(report.value).limits[0]).toMatchObject({ scope: "session", spentUsd: 0.000104, reservedUsd: 0, unresolvedCalls: 0 });
  const usage = await core.bridge.call("getUsage", { query: { group: "session", session: session.id } });
  if (!usage.ok) throw new Error(usage.error.message);
  const receipt = UsageReport.parse(usage.value).rows[0];
  expect(receipt?.calls).toBe(4);
  expect(receipt?.costUsd.total).toBeCloseTo(0.000104, 9);
  expect(events.some(event => event.type === "mermaide.attention")).toBe(false);
  expect((await core.bridge.call("getTurn", { params: { id: turn.id } })).ok).toBe(true);
}, 30_000);
