import { expect, it } from "vitest";
import { WebviewRelay } from "../../src/bridge/relay.ts";
import { CHAT_ROUTES } from "../../src/chat/routes.ts";

it("permits chat decision inspection and feedback but refuses settings and execution", async () => {
  const calls: string[] = [], messages: unknown[] = [];
  const relay = new WebviewRelay({ call: async route => { calls.push(route); return { ok: true, value: {} }; } });
  const port = { postMessage: (message: unknown) => { messages.push(message); return true; } };
  const detach = relay.attach(port, { routes: CHAT_ROUTES });
  try {
    for (const route of ["getDecisions", "postDecisionFeedback", "putDecisionSettings", "executeCommand", "putSecret"]) relay.receive(port, { type: "core.call", id: route, route, request: {} });
    await Promise.resolve(); await Promise.resolve();
    expect(calls).toEqual(["getDecisions", "postDecisionFeedback"]);
    for (const id of ["putDecisionSettings", "executeCommand", "putSecret"]) expect(messages).toContainEqual({ type: "result", id, result: { ok: false, error: { status: 403, code: "forbidden", message: `This view can't call ${id}.` } } });
  } finally { detach(); }
});
