import { expect, it } from "vitest";
import { SessionId, TurnId } from "@mermaide/protocol";
import { Router } from "../src/router.ts";

const sessionId = SessionId.parse("ses_0000000000000000000000000d"), turnId = TurnId.parse("trn_0000000000000000000000000d");
const input = { key: "session:" + sessionId, sessionId, turnId, step: 1, roles: { default: ["test/first", "test/second"] } };

it("uses an escalation hint only after an established clean checkpoint", async () => {
  const router = new Router({ available: async () => true });
  expect((await router.select({ ...input, escalationHint: true })).model).toBe("test/first");
  router.emitted(input.key);
  expect((await router.select({ ...input, step: 2, escalationHint: true })).model).toBe("test/first");
  router.checkpoint(input.key, { id: "accepted", kind: "accepted" });
  expect(await router.select({ ...input, step: 3, escalationHint: true })).toMatchObject({ model: "test/second", reason: "escalation:decision-hint" });
});

it("does not let an escalation hint replace an explicit pin", async () => {
  const router = new Router({ available: async () => true });
  await router.select({ ...input, pinnedModel: "test/first" });
  expect(await router.select({ ...input, step: 2, escalationHint: true })).toMatchObject({ model: "test/first", reason: "pinned" });
});

it("does not escalate into an unavailable model", async () => {
  const router = new Router({ available: async model => model === "test/first" });
  await router.select(input);
  expect((await router.select({ ...input, step: 2, escalationHint: true })).model).toBe("test/first");
});

it("rejects stale candidate configuration after asynchronous admission without saving a choice", async () => {
  let current = true;
  const router = new Router({ available: async () => { current = false; return true; } });
  await expect(router.select({ ...input, isCurrent: () => current })).rejects.toThrow("Routing context changed during selection");
  expect(router.state(input.key)).toBeUndefined();
  expect(router.decisions(turnId)).toEqual([]);
});
