import { describe, expect, it } from "vitest";
import { WebviewRelay } from "../../src/bridge/relay.ts";
import { CHAT_ROUTES } from "../../src/chat/routes.ts";

describe("chat command route grants", () => {
  it("allows catalogue discovery while refusing direct mutating dispatch from a webview", async () => {
    const calls: string[] = []; const messages: unknown[] = [];
    const relay = new WebviewRelay({ call: async (route) => { calls.push(route); return { ok: true, value: { commands: [] } }; } });
    const port = { postMessage: (message: unknown) => { messages.push(message); return true; } }; const detach = relay.attach(port, { routes: CHAT_ROUTES });
    try {
      for (const route of ["executeCommand", "executeGlobalCommand"]) relay.receive(port, { type: "core.call", id: route, route, request: { body: { command: "new", arguments: "" } } });
      relay.receive(port, { type: "core.call", id: "catalogue", route: "listCommands", request: {} }); await Promise.resolve(); await Promise.resolve();
      expect(calls).toEqual(["listCommands"]);
      for (const id of ["executeCommand", "executeGlobalCommand"]) expect(messages).toContainEqual({ type: "result", id, result: { ok: false, error: { status: 403, code: "forbidden", message: `This view can't call ${id}.` } } });
    } finally { detach(); }
  });
});
