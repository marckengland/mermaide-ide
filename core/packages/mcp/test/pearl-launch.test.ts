import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { Egress } from "@mermaide/egress";
import { Keychain } from "@mermaide/keychain";
import type { ToolContext } from "@mermaide/engine";
import type { SessionId, TurnId } from "@mermaide/protocol";
import { memoryBackend } from "../../keychain/test/support/memory.ts";
import { McpManager, parseServers } from "../src/index.ts";
import { startHttpFixture } from "./support.ts";

it("uses host-owned cwd and literal foreign values without secret resolution", async () => {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "pearl-launch-"))), egress = new Egress({ auditLog: path.join(root, "egress.jsonl") });
  const fixture = await startHttpFixture();
  let prepared = 0;
  const manager = new McpManager({ workspace: process.cwd(), egress, keychain: new Keychain({ backend: memoryBackend() }), baseEnv: { PATH: process.env.PATH },
    secrets: { prepare: async () => { prepared++; throw new Error("Foreign literals cannot resolve Core secrets"); } },
    sandbox: { wrap: async target => { expect(target.cwd).toBe(root); return { command: target.file, args: target.args, cwd: target.cwd, env: target.env, sandboxed: true, release: async () => {} }; } },
    profile: () => ({ writable: [], readOnly: [], denyRead: { home: root, patterns: [], paths: [] }, network: { kind: "none" } }),
  });
  try {
    const servers = [{ name: "local", scope: "workspace" as const, source: { connector: "mermaide" as const, path: path.join(root, "plugin.json") }, overridden: [], cwd: root, literalConfig: true, config: { command: process.execPath, args: [fileURLToPath(new URL("./fixtures/stdio-server.mjs", import.meta.url)), "$env:CORE_SECRET"], env: { FIXTURE_TOKEN: "$env:CORE_SECRET" }, sandbox: true } }, { name: "remote", scope: "workspace" as const, source: { connector: "mermaide" as const, path: path.join(root, "plugin.json") }, overridden: [], literalConfig: true, config: { url: fixture.mcpUrl, headers: { "X-Api-Key": "$env:CORE_SECRET" } } }];
    const first = parseServers(servers).specs[0]!.fingerprint;
    expect(parseServers([{ ...servers[0]!, cwd: process.cwd() }]).specs[0]!.fingerprint).not.toBe(first);
    expect(parseServers([{ ...servers[0]!, literalConfig: false }]).specs[0]!.fingerprint).not.toBe(first);
    await manager.apply(servers);
    expect(manager.status().map(status => status.state.kind)).toEqual(["connected", "connected"]); expect(prepared).toBe(0);
    const tool = manager.tools().find(tool => tool.name === "mcp:local.token")!;
    const context: ToolContext = { sessionId: "session" as SessionId, turnId: "turn" as TurnId, callId: "call", idempotencyKey: "once", signal: new AbortController().signal };
    expect((await tool.run({}, context)).output).toBe("token=$env:CORE_SECRET arg=$env:CORE_SECRET");
    expect(fixture.seenHeaders.some(headers => headers["x-api-key"] === "$env:CORE_SECRET")).toBe(true);
  } finally { await manager.close(); await fixture.close(); await egress.close(); rmSync(root, { recursive: true, force: true }); }
});
