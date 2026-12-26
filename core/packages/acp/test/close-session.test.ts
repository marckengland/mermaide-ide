import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { SessionId, ok, type CoreClient } from "@mermaide/protocol";
import { createAcpAgent, MemorySessions } from "../src/index.ts";

it("ends the Core session runtime when the client explicitly closes an ACP session", async () => {
  const cwd = realpathSync.native(mkdtempSync(join(tmpdir(), "acp-close-"))), id = SessionId.parse("ses_" + "c".repeat(26));
  const sessions = new MemorySessions(); sessions.set({ id, coreId: id, cwd, mode: "vibe", boundMode: "vibe" });
  const calls: unknown[] = [];
  const core = { call: async (route: string, request: unknown) => { calls.push({ route, request }); return ok({ sessionId: id }); } } as CoreClient;
  const adapter = createAcpAgent({ core, cwd, sessions, version: "test" });
  try {
    await adapter.initialize({ protocolVersion: 1, clientCapabilities: {} });
    await adapter.closeSession({ sessionId: id });
    expect(calls).toEqual([{ route: "endSession", request: { params: { id } } }]);
  } finally { await adapter.close(); rmSync(cwd, { recursive: true, force: true }); }
});
