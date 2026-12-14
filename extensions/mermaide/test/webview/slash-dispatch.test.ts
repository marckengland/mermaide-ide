import { describe, expect, it } from "vitest";
import { ChatComposer } from "../../src/chat/composer.ts";
import { ChatStore, type CoreCall } from "../../src/chat/store.ts";

function fixture() {
  const calls: { route: string; request: unknown }[] = [];
  const call: CoreCall = async (route, request) => { calls.push({ route, request }); return route === "executeGlobalCommand" ? { ok: true, value: { kind: "output", text: "No usage yet", format: "text" } } : { ok: false, error: { status: 400, code: "bad_request", message: "must dispatch the built-in" } }; };
  const store = new ChatStore({ call, onLog: () => {} });
  const composer = new ChatComposer(store, { call, resolve: async () => { throw new Error("commands must not read attachments"); }, pick: async () => null, chooseExportFormat: async () => undefined, save: async () => null, rememberDefaults: () => {} });
  const send = (id: string, text = "/usage") => composer.handle({ type: "chat.send", id, sessionId: null, text, references: [], images: [], mode: "queue" });
  return { composer, calls, send, store };
}
describe("composer built-in dispatch", () => {
  it("dispatches draft commands through Core without creating a throwaway session or a model turn", async () => {
    const { send, calls } = fixture();
    expect(await send("cmd-1")).toMatchObject({ ok: true, value: { kind: "output", text: "No usage yet" } });
    expect(calls).toHaveLength(1); expect(calls[0]).toMatchObject({ route: "executeGlobalCommand", request: { body: { command: "usage", arguments: "", selection: { agent: "build" } } } });
  });
  it("coalesces repeated command request IDs and rejects reuse with changed input", async () => {
    const { send, calls } = fixture();
    const results = await Promise.all([send("cmd-1"), send("cmd-1")]); expect(results.every((result) => result?.ok)).toBe(true); expect(calls).toHaveLength(1);
    expect(await send("cmd-1", "/new")).toMatchObject({ ok: false, error: { status: 409 } }); expect(calls).toHaveLength(1);
  });
  it("rejects command attachments before reading them and keeps errors as failed sends", async () => {
    const { composer, calls } = fixture();
    expect(await composer.handle({ type: "chat.send", id: "cmd-2", sessionId: null, text: "/context", references: [{ kind: "file", label: "#File secret", source: "secret" }], images: [], mode: "queue" })).toMatchObject({ ok: false, error: { status: 400 } }); expect(calls).toEqual([]);
  });
});
