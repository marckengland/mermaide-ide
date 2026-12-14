import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { ConfigService, SafetyGate } from "@mermaide/config";
import { Egress } from "@mermaide/egress";
import { Keychain } from "@mermaide/keychain";
import { McpManager } from "@mermaide/mcp";
import { SecretReferences } from "@mermaide/policy";
import type { ToolContext } from "@mermaide/engine";
import type { SessionId, TurnId } from "@mermaide/protocol";
import { memoryBackend } from "../../keychain/test/support/memory.ts";
import { PearlRuntime } from "../src/pearls.ts";
import { writeTree } from "../../config/test/support.ts";

it("retries a failed private server on explicit reactivation while retaining a healthy connection", async () => {
  const workspace = realpathSync(mkdtempSync(path.join(tmpdir(), "pearl-reconnect-"))), userConfigDir = path.join(workspace, "user"); mkdirSync(userConfigDir);
  const allow = path.join(workspace, "allow-retry"), healthyStarts = path.join(workspace, "healthy-starts"), retryStarted = path.join(workspace, "retry-started"), root = path.join(workspace, ".mermaide/pearls/kit");
  writeTree(root, { "PEARL.md": "---\nname: kit\ndescription: Retry owned fixtures\nkeywords: [retry]\n---\n", "server.mjs": readFileSync(new URL("./fixtures/pearl-server.mjs", import.meta.url), "utf8"), "retry.mjs": 'import{existsSync}from"node:fs";if(!existsSync(process.argv[2]))process.exit(2);process.argv[2]=process.argv[3];await import("./server.mjs");', "healthy.mjs": 'import{appendFileSync}from"node:fs";appendFileSync(process.argv[2],"start\\n");process.argv[2]=undefined;await import("./server.mjs");', "mcp.json": { mcpServers: { healthy: { command: process.execPath, args: ["healthy.mjs", healthyStarts] }, retry: { command: process.execPath, args: ["retry.mjs", allow, retryStarted] } } } });
  const gate = new SafetyGate({ workspace, home: workspace, userConfigDir, dataDir: path.join(workspace, "private"), workspaceTrusted: true }), config = new ConfigService({ workspace, home: workspace, userConfigDir, safety: gate });
  await config.compile(); const review = gate.reviews().find(review => review.kind === "pearl")!; await gate.approve(review.reviewId, review.reviewHash); await config.compile();
  const egress = new Egress({ auditLog: path.join(workspace, "audit.jsonl") });
  const runtime = new PearlRuntime({ workspace, config, gate, readAccess: () => ({ allowed: true }), redact: text => text, createManager: info => new McpManager({ workspace, egress, keychain: new Keychain({ backend: memoryBackend() }), secrets: new SecretReferences({ lookups: [] }), baseEnv: {}, stillAdmitted: () => info.current(), admit: async () => { if (!info.current()) throw new Error("Source changed"); }, sandbox: { wrap: async target => ({ command: target.file, args: target.args, cwd: target.cwd, env: target.env, sandboxed: true, release: async () => {} }) }, profile: () => ({ writable: [], readOnly: [], denyRead: { home: workspace, patterns: [], paths: [] }, network: { kind: "none" } }) }) });
  const context: ToolContext = { sessionId: "session" as SessionId, turnId: "turn" as TurnId, callId: "call", idempotencyKey: "once", signal: new AbortController().signal };
  try {
    const entry = runtime.list()[0]!;
    const first = await runtime.activate(entry, context) as { servers: { name: string; state: string }[] };
    expect(first.servers).toContainEqual({ name: "healthy", state: "connected" }); expect(first.servers.find(server => server.name === "retry")?.state).toBe("failed"); expect(existsSync(retryStarted)).toBe(false);
    writeFileSync(allow, "allow");
    const second = await runtime.activate(entry, context) as { servers: { name: string; state: string }[] };
    expect(second.servers.map(server => server.state)).toEqual(["connected", "connected"]); expect(existsSync(retryStarted)).toBe(true); expect(readFileSync(healthyStarts, "utf8")).toBe("start\n");
    expect(await runtime.use(entry, { server: "retry", tool: "echo", arguments: { text: "reconnected" } }, context)).toMatchObject({ output: "PEARL_MCP_RESULT:reconnected" });
  } finally { await runtime.close(); await egress.close(); rmSync(workspace, { recursive: true, force: true }); }
}, 15_000);
