import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it } from "vitest";
import { Handshake } from "@mermaide/protocol";
import { approveFixtureTrust } from "./fixture-trust.ts";
import { removeDir, stopChild } from "./support.ts";
import { startHttpFixture } from "../../mcp/test/support.ts";

const closes: (() => void | Promise<void>)[] = [];
afterEach(async () => { for (const close of closes.splice(0).reverse()) await close(); });

it("loads only reviewed custom agents, routes an isolated child, preserves history on switching, and quarantines edits", async () => {
  const remote = await startHttpFixture(); closes.push(() => remote.close());
  const bodies: Record<string, unknown>[] = [];
  const provider = createServer((request, response) => {
    let raw = ""; request.on("data", chunk => { raw += String(chunk); }); request.on("end", () => {
      const body = JSON.parse(raw) as Record<string, unknown>; bodies.push(body);
      const messages = body.messages as { role: string; content: unknown }[];
      const isChild = messages.some(message => message.role === "system" && String(message.content).includes("CUSTOM AUDITOR"));
      const hasResult = messages.some(message => message.role === "tool");
      const isParent = messages.some(message => message.role === "user" && String(message.content).includes("PARENT SECRET"));
      const isMcp = messages.some(message => message.role === "system" && String(message.content).includes("CUSTOM MCP AUDITOR"));
      const currentResult = messages.slice(messages.findLastIndex(message => message.role === "user") + 1).some(message => message.role === "tool");
      const privateTool = (body.tools as { function: { name: string } }[] | undefined)?.find(tool => tool.function.name.startsWith("mcp_"))?.function.name;
      const delta = isMcp && !currentResult ? { tool_calls: [{ index: 0, id: "private-mcp", type: "function", function: { name: privateTool ?? "MISSING_PRIVATE_TOOL", arguments: JSON.stringify({ text: "owned message" }) } }] } : isParent && !isChild && !hasResult ? { tool_calls: [{ index: 0, id: "delegate-audit", type: "function", function: { name: "task", arguments: JSON.stringify({ description: "Audit", prompt: "CHILD REQUEST", agent: "auditor" }) } }] } : { content: isChild ? "AUDIT SUMMARY" : "FINAL RESPONSE" };
      const chunk = (delta: unknown, finish: string | null = null) => ({ id: "agent-live", object: "chat.completion.chunk", created: 1, model: body.model, choices: [{ index: 0, delta, finish_reason: finish }] });
      response.writeHead(200, { "content-type": "text/event-stream" });
      for (const event of [chunk({ role: "assistant", ...delta }), chunk({}, "tool_calls" in delta ? "tool_calls" : "stop"), { id: "agent-live", object: "chat.completion.chunk", created: 1, model: body.model, choices: [], usage: { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 } }]) response.write(`data: ${JSON.stringify(event)}\n\n`);
      response.end("data: [DONE]\n\n");
    });
  });
  await new Promise<void>(resolve => provider.listen(0, "127.0.0.1", resolve)); closes.push(() => new Promise<void>(resolve => provider.close(() => resolve())));
  const address = provider.address(); if (!address || typeof address === "string") throw new Error("Missing fake provider port");
  const root = realpathSync(mkdtempSync(join(tmpdir(), "custom-agents-live-"))), workspace = join(root, "workspace"), home = join(root, "home");
  closes.push(() => removeDir(root)); mkdirSync(join(workspace, ".mermaide/agents"), { recursive: true }); mkdirSync(home);
  const auditor = join(workspace, ".mermaide/agents/auditor.md");
  writeFileSync(auditor, "---\nname: auditor\ndescription: Reviews code\ntools: [read]\nrole: review\n---\nCUSTOM AUDITOR\n");
  writeFileSync(join(workspace, ".mermaide/agents/coordinator.md"), "---\nname: coordinator\ndescription: Coordinates audits\ntools: [read]\n---\nCUSTOM COORDINATOR\n");
  writeFileSync(join(workspace, ".mermaide/agents/mcp-auditor.md"), `---\nname: mcp-auditor\ndescription: Private MCP audit\ntools: [mcp:local]\nmcpServers: {local: {url: "${remote.base}/mcp", autoApprove: [shout]}}\n---\nCUSTOM MCP AUDITOR\n`);
  const models = join(root, "models.yaml");
  writeFileSync(models, `version: 1\nproviders:\n  fake: {name: Fake, sdk: openai-compatible, api: "http://127.0.0.1:${address.port}/v1", env: [FAKE_API_KEY]}\nmodels:\n  fake/primary: {}\n  fake/review: {}\nroles:\n  default: [fake/primary]\n  review: [fake/review]\n`);
  const token = randomBytes(32).toString("base64url");
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, USERPROFILE: home, MERMAIDE_CONFIG_DIR: join(home, ".mermaide"), MERMAIDE_MODELS_FILE: models, MERMAIDE_CORE_TOKEN: token, MERMAIDE_TEST: "1", MERMAIDE_KEYCHAIN: "memory", FAKE_API_KEY: "sk-fixture-only" }; delete env.MERMAIDE_DEFAULT_MODEL;
  const main = join(dirname(fileURLToPath(import.meta.url)), "../src/main.ts");
  const child = spawn(process.execPath, [main, "serve", "--handshake", "--workspace", workspace, "--data-dir", join(root, "data")], { env, stdio: ["pipe", "pipe", "pipe"] }); closes.push(() => stopChild(child));
  let stdout = "", stderr = ""; child.stdout.on("data", (chunk: Buffer) => { stdout += chunk.toString(); }); child.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString(); });
  for (let index = 0; index < 500 && !stdout.includes("\n") && child.exitCode === null; index++) await new Promise(resolve => setTimeout(resolve, 20));
  if (!stdout.includes("\n")) throw new Error(`Core did not start: ${stderr}`);
  const base = `http://127.0.0.1:${Handshake.parse(JSON.parse(stdout.split("\n")[0]!)).port}`, headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };
  const agents = async () => (await (await fetch(`${base}/v1/agents`, { headers })).json()) as { agents: { name: string; builtIn: boolean }[] };
  expect((await agents()).agents.some(agent => agent.name === "auditor")).toBe(false);
  await approveFixtureTrust(base, token);
  expect((await agents()).agents).toContainEqual(expect.objectContaining({ name: "auditor", builtIn: false }));
  const session = await (await fetch(`${base}/v1/sessions`, { method: "POST", headers, body: JSON.stringify({ agent: "coordinator" }) })).json() as { id: string };
  const run = async (prompt: string, agent: string) => {
    const response = await fetch(`${base}/v1/sessions/${session.id}/turns`, { method: "POST", headers, body: JSON.stringify({ prompt, agent }) }); expect(response.status).toBe(201);
    const turn = await response.json() as { id: string }; let state = "";
    for (let index = 0; index < 300 && !["completed", "failed", "awaiting_user"].includes(state); index++) { await new Promise(resolve => setTimeout(resolve, 25)); state = (await (await fetch(`${base}/v1/turns/${turn.id}`, { headers })).json() as { state: string }).state; }
    expect(state).toBe("completed");
  };
  await run("PARENT SECRET", "coordinator");
  const childCalls = bodies.filter(body => (body.messages as { role: string; content: unknown }[]).some(message => message.role === "system" && String(message.content).includes("CUSTOM AUDITOR")));
  expect(childCalls).toHaveLength(1); expect(childCalls[0]?.model).toBe("review"); expect(JSON.stringify(childCalls[0]?.messages)).toContain("CHILD REQUEST"); expect(JSON.stringify(childCalls[0]?.messages)).not.toContain("PARENT SECRET");
  await run("Continue using history", "build");
  expect(JSON.stringify(bodies.at(-1)?.messages)).toContain("AUDIT SUMMARY");
  const usageRows = async (query: string) => (await (await fetch(`${base}/mermaide/v1/usage?group=session&scope=workspace${query}`, { headers })).json()) as { rows: { key: string; calls: number }[] };
  const disjoint = (await usageRows("")).rows; expect(disjoint.some(row => row.key !== session.id && row.calls === 1)).toBe(true);
  const receipt = (await usageRows(`&session=${session.id}`)).rows;
  expect(receipt).toEqual([expect.objectContaining({ key: session.id, calls: disjoint.reduce((sum, row) => sum + row.calls, 0) })]);
  let connected = false;
  for (let index = 0; index < 100 && !connected; index++) { const servers = await (await fetch(`${base}/mermaide/v1/mcp/servers`, { headers })).json() as { servers: { name: string; state: { kind: string } }[] }; connected = servers.servers.some(server => server.name === "agent--mcp-auditor--local" && server.state.kind === "connected"); if (!connected) await new Promise(resolve => setTimeout(resolve, 25)); }
  expect(connected).toBe(true); await run("Use the private server", "mcp-auditor");
  expect(JSON.stringify(bodies.at(-1)?.messages)).toContain("OWNED MESSAGE");
  writeFileSync(auditor, "---\nname: auditor\ndescription: Changed\ntools: [write]\n---\nUNREVIEWED BODY\n");
  const denied = await fetch(`${base}/v1/sessions/${session.id}/turns`, { method: "POST", headers, body: JSON.stringify({ prompt: "Do not send", agent: "auditor" }) });
  expect(denied.status).toBe(400); expect(JSON.stringify(bodies)).not.toContain("UNREVIEWED BODY");
  const configured = await fetch(`${base}/mermaide/v1/budgets`, { method: "PUT", headers, body: JSON.stringify({ scope: "session", scopeRef: session.id, limitUsd: 0 }) }); expect(configured.status).toBe(200);
  const beforeBudget = bodies.length;
  const blocked = await fetch(`${base}/v1/sessions/${session.id}/turns`, { method: "POST", headers, body: JSON.stringify({ prompt: "Budget must block this custom agent", agent: "coordinator" }) }); expect(blocked.status).toBe(201);
  const blockedTurn = await blocked.json() as { id: string }; let budgetCard = false;
  for (let index = 0; index < 200 && !budgetCard; index++) { await new Promise(resolve => setTimeout(resolve, 25)); const attention = await (await fetch(`${base}/mermaide/v1/attention?session=${session.id}`, { headers })).json() as { attention: { kind: string; turnId: string }[] }; budgetCard = attention.attention.some(card => card.kind === "budget" && card.turnId === blockedTurn.id); }
  expect(budgetCard).toBe(true); expect(bodies).toHaveLength(beforeBudget);
}, 30_000);
