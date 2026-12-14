import { expect, it } from "vitest";
import { WebviewRelay } from "../../src/bridge/relay.ts";
it("reserves native storage commands for the Storage panel and never grants it the maintenance API", async () => {
  const commands: string[] = [], calls: string[] = [];
  const relay = new WebviewRelay({ command: command => { commands.push(command); }, call: async route => { calls.push(route); return { ok: true, value: {} }; } });
  const port = { postMessage: () => true }; relay.attach(port);
  relay.receive(port, { type: "command.run", command: "mermaide.storage.export" }); expect(commands).toEqual([]);
  const storage = { postMessage: () => true }; relay.attach(storage, { routes: new Set(["getStorage", "putRetention"]), storage: true });
  relay.receive(storage, { type: "command.run", command: "mermaide.storage.clean.sessions" }); expect(commands).toEqual(["mermaide.storage.clean.sessions"]);
  for (const route of ["getStorage", "putRetention", "putDataMaintenance"]) relay.receive(storage, { type: "core.call", id: route, route, request: {} });
  await Promise.resolve(); expect(calls).toEqual(["getStorage", "putRetention"]);
});
