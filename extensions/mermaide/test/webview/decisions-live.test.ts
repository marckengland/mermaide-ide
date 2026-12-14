import { afterEach, expect, it } from "vitest";
import { dirname, join } from "node:path";
import { openDecisionStore } from "@mermaide/telemetry";
import { DecisionPage, DecisionSettingsReport, Session } from "@mermaide/protocol";
import { startCore, until } from "./support/live-core.ts";
import { decisionFixture } from "./support/decision-fixture.ts";

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

it("persists Core decision settings and feedback across restart without a provider request", async () => {
  const core = await startCore(cleanups, { replies: [] });
  const status = await core.bridge.call("coreStatus", {});
  expect(status.ok).toBe(true); if (!status.ok) throw new Error(status.error.message);
  const hash = (status.value as { workspaceHash: string }).workspaceHash;
  const store = openDecisionStore(join(dirname(core.workspace), "data", "telemetry.db"), { workspaceHash: hash });
  cleanups.push(() => store.close());
  const row = await decisionFixture({ workspaceHash: hash, sessionId: "session-fixture", turnId: "turn-fixture", messageId: "turn-fixture:1" });
  const { feedback, ...stored } = row;
  store.append(stored);
  expect(await core.bridge.call("putDecisionSettings", { body: { point: "task_role", mode: "shadow", timeoutMs: 1500, expectedRevision: 0 } })).toMatchObject({ ok: true });
  expect(await core.bridge.call("postDecisionFeedback", { params: { id: row.id }, body: { sessionId: row.sessionId, messageId: row.messageId, questionId: "role", verdict: false, expectedRevision: 0 } })).toMatchObject({ ok: true });
  const pid = core.bridge.pid;
  await core.bridge.restart();
  await until(() => core.bridge.state.kind === "healthy" && core.bridge.pid !== pid, "the restarted isolated Core");
  const settings = await core.bridge.call("getDecisionSettings", {});
  expect(settings.ok).toBe(true); if (!settings.ok) throw new Error(settings.error.message);
  expect(DecisionSettingsReport.parse(settings.value).settings.find(point => point.point === "task_role")).toMatchObject({ mode: "shadow", timeoutMs: 1500, revision: 1 });
  const listed = await core.bridge.call("getDecisions", { query: {} });
  expect(listed.ok).toBe(true); if (!listed.ok) throw new Error(listed.error.message);
  const page = DecisionPage.parse(listed.value);
  expect(page.records).toHaveLength(1);
  expect(page.records[0]).toMatchObject({ id: row.id, feedback: [{ verdict: false, correctLabel: null, revision: 1 }] });
  expect(JSON.stringify(page)).not.toContain("Ordinary private source");
  expect(core.bodies).toEqual([]);
}, 30000);

it("keeps ordinary chat to one primary request while all decision points remain off and unwired", async () => {
  const core = await startCore(cleanups, { replies: [{ pieces: ["One ordinary reply."] }] });
  const created = await core.bridge.call("createSession", { body: { title: "Default-off decision fixture" } });
  if (!created.ok) throw new Error(created.error.message);
  const session = Session.parse(created.value);
  let completed = false;
  const stop = core.bridge.onEvent(event => {
    const data = event.data as { sessionId?: string; to?: string };
    if (event.type === "turn.state" && data.sessionId === session.id && data.to === "completed") completed = true;
  });
  try {
    expect(await core.bridge.call("createTurn", { params: { id: session.id }, body: { prompt: "Reply once without using tools." } })).toMatchObject({ ok: true });
    await until(() => completed, "the ordinary default-off turn to complete");
    expect(core.bodies).toHaveLength(1);
    const result = await core.bridge.call("getDecisions", { query: { sessionId: session.id } });
    if (!result.ok) throw new Error(result.error.message);
    expect(DecisionPage.parse(result.value).records).toEqual([]);
  } finally { stop(); }
}, 30000);
