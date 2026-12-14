import { describe, expect, it } from "vitest";
import { WebviewRelay } from "../../src/bridge/relay.ts";
import { ChatStore } from "../../src/chat/store.ts";
import { ChatSync } from "../../src/chat/sync.ts";

describe("workspace-link host grant", () => {
  it("only forwards links from an attached chat view and returns the admitted navigation result", async () => {
    const opened: string[] = []; const sent: unknown[] = [];
    const store = new ChatStore({ call: async () => ({ ok: false, error: { status: 503, code: "unavailable", message: "offline" } }), onLog: () => {} });
    const sync = new ChatSync(store, { openLink: async (href) => { opened.push(href); return { ok: true, value: null }; } });
    const port = { postMessage: (message: unknown) => { sent.push(message); return true; } }; const relay = new WebviewRelay();
    const stopView = sync.attach(port, { visible: () => true }); const stopRelay = relay.attach(port);
    try {
      relay.receive(port, { type: "chat.openLink", id: "ungranted", href: "source.ts#L3" }); await Promise.resolve();
      expect(opened).toEqual([]); expect(sent).toContainEqual({ type: "result", id: "ungranted", result: { ok: false, error: { status: 403, code: "forbidden", message: "Only chat views can do this." } } });
      stopRelay(); const detach = relay.attach(port, { chat: sync });
      relay.receive(port, { type: "chat.openLink", id: "granted", href: "source.ts#L3" }); await Promise.resolve(); await Promise.resolve();
      expect(opened).toEqual(["source.ts#L3"]); expect(sent).toContainEqual({ type: "result", id: "granted", result: { ok: true, value: null } }); detach();
    } finally { stopRelay(); stopView(); sync.dispose(); }
  });
});
