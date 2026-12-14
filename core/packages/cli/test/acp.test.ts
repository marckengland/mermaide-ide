import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable, Writable } from "node:stream";
import { fileURLToPath } from "node:url";
import { client, ndJsonStream, type SessionNotification } from "@agentclientprotocol/sdk";
import { afterEach, expect, it } from "vitest";
import { parseCommand } from "../src/args.ts";
import { connectCore, type ConnectedCore } from "../src/connect.ts";
import { approveFixtureTrust } from "./fixture-trust.ts";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
const main = fileURLToPath(new URL("../src/main.ts", import.meta.url));
const stop = async (child: ChildProcessWithoutNullStreams) => { child.stdin.end(); if (child.exitCode !== null) return; await new Promise<void>((resolve) => { const timer = setTimeout(() => child.kill("SIGKILL"), 7000); child.once("exit", () => { clearTimeout(timer); resolve(); }); }); };

it("parses ACP without a TTY or session argument and rejects unsafe/unknown switches", () => {
  expect(parseCommand(["acp"])).toEqual({ ok: true, command: { kind: "acp", args: {} } });
  expect(parseCommand(["acp", "--workspace", "/tmp/project", "--data-dir", "/tmp/private"])).toMatchObject({ ok: true, command: { kind: "acp", args: { workspace: "/tmp/project", dataDir: "/tmp/private" } } });
  for (const flag of ["--session", "--token", "--handshake", "--port"]) expect(parseCommand(["acp", flag, "x"]).ok).toBe(false);
});

it.skipIf(process.platform === "win32")("drives an attached Core over SDK stdio, reports usage, cancels, replays, and preserves Core lifetime", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "mermaide-acp-e2e-"))); cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const workspace = join(root, "workspace"), home = join(root, "home"), dataDir = join(root, "data"), models = join(root, "models.yaml"); mkdirSync(workspace); mkdirSync(home);
  const modelCalls: string[] = [];
  const server = createServer((request, response) => {
    let body = ""; request.on("data", (bytes: Buffer) => { body += bytes.toString(); }); request.on("end", () => {
      modelCalls.push(body);
      if (body.includes("hold-this-acp-turn")) { response.writeHead(200, { "content-type": "text/event-stream" }); response.write(": waiting\n\n"); return; }
      response.writeHead(200, { "content-type": "text/event-stream" });
      const events = [{ id: "c", object: "chat.completion.chunk", created: 1, model: "m", choices: [{ index: 0, delta: { role: "assistant", content: "ACP fixture reply" }, finish_reason: null }] }, { id: "c", object: "chat.completion.chunk", created: 1, model: "m", choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 20, completion_tokens: 4, total_tokens: 24, prompt_tokens_details: { cached_tokens: 0 } } }];
      for (const event of events) response.write(`data: ${JSON.stringify(event)}\n\n`); response.end("data: [DONE]\n\n");
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => { server.closeAllConnections(); return new Promise<void>((resolve) => server.close(() => resolve())); });
  const address = server.address(); if (!address || typeof address === "string") throw new Error("Fake provider did not bind.");
  writeFileSync(models, `version: 1
providers:
  fake: { name: Fake, sdk: openai-compatible, api: "http://127.0.0.1:${address.port}/v1", env: [FAKE_API_KEY] }
models:
  fake/model: { contextWindow: 10000, price: { input: 1, output: 1 } }
roles:
  default: [fake/model]
`);
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, USERPROFILE: home, MERMAIDE_CONFIG_DIR: join(home, ".mermaide"), MERMAIDE_MODELS_FILE: models, FAKE_API_KEY: "test-only", MERMAIDE_TEST: "1", MERMAIDE_KEYCHAIN: "memory", MERMAIDE_SANDBOX: "off" };
  delete env.MERMAIDE_DEFAULT_MODEL;
  const owner: ConnectedCore = await connectCore({ workspace, dataDir, startIfMissing: true, launch: { executable: process.execPath, args: [main], env } }); cleanups.push(() => owner.close());
  await approveFixtureTrust("http://127.0.0.1:" + owner.run.port, owner.token);
  const child = spawn(process.execPath, [main, "acp", "--workspace", workspace, "--data-dir", dataDir], { env, stdio: ["pipe", "pipe", "pipe"] }); cleanups.push(() => stop(child));
  let stderr = "", stdout = ""; child.stderr.on("data", (bytes: Buffer) => { stderr += bytes.toString(); }); child.stdout.on("data", (bytes: Buffer) => { stdout += bytes.toString(); });
  const updates: SessionNotification[] = [];
  const connection = client({ name: "stdio-conformance" }).onNotification("session/update", ({ params }) => { updates.push(params); }).onRequest("session/request_permission", () => ({ outcome: { outcome: "cancelled" } })).connect(ndJsonStream(Writable.toWeb(child.stdin), Readable.toWeb(child.stdout)));
  cleanups.push(() => connection.close());
  const init = await connection.agent.request("initialize", { protocolVersion: 1, clientCapabilities: {} }); expect(init.agentInfo?.name).toBe("mermaide");
  const session = await connection.agent.request("session/new", { cwd: workspace, mcpServers: [] });
  const reply = await connection.agent.request("session/prompt", { sessionId: session.sessionId, prompt: [{ type: "text", text: "hello ACP" }] });
  expect(reply.stopReason).toBe("end_turn");
  expect(updates).toContainEqual(expect.objectContaining({ sessionId: session.sessionId, update: expect.objectContaining({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ACP fixture reply" } }) }));
  expect(updates).toContainEqual(expect.objectContaining({ update: expect.objectContaining({ sessionUpdate: "usage_update", size: 10000, _meta: expect.objectContaining({ "mermaide/usage": expect.objectContaining({ output: 4 }) }) }) }));
  const held = connection.agent.request("session/prompt", { sessionId: session.sessionId, prompt: [{ type: "text", text: "hold-this-acp-turn" }] });
  await expect.poll(() => modelCalls.some((body) => body.includes("hold-this-acp-turn")), { timeout: 10000 }).toBe(true);
  await connection.agent.notify("session/cancel", { sessionId: session.sessionId }); expect((await held).stopReason).toBe("cancelled");
  updates.length = 0; await connection.agent.request("session/load", { sessionId: session.sessionId, cwd: workspace, mcpServers: [] });
  expect(updates.some((item) => item.update.sessionUpdate === "agent_message_chunk" && item.update.content.type === "text" && item.update.content.text === "ACP fixture reply")).toBe(true);
  await stop(child);
  expect(child.exitCode).toBe(0); expect(stderr).toBe("");
  expect((await owner.client.call("health", {})).ok).toBe(true);
  for (const line of stdout.trim().split("\n")) expect(JSON.parse(line).jsonrpc).toBe("2.0");
  expect(stdout).not.toContain(owner.token);
}, 30000);
