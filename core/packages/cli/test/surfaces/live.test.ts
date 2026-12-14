import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { Agent } from "undici";
import { Egress } from "@mermaide/egress";
import { Keychain, memoryBackend } from "@mermaide/keychain";
import { Redactor } from "@mermaide/policy";
import { Handshake, createClient } from "@mermaide/protocol";
import { SurfaceStore } from "../../src/surfaces/store.ts";
import { MessagingService } from "../../src/surfaces/service.ts";
import { createSurfaceCore } from "../../src/surfaces/runtime.ts";
import { companionCoreFetch } from "../../src/companion-core-fetch.ts";
import { record } from "../../src/surfaces/codecs.ts";
import { approveFixtureTrust } from "../fixture-trust.ts";
import { stopChild } from "../support.ts";
import { botPeer } from "./peer.ts";

async function until(check: () => boolean | Promise<boolean>) { const end = Date.now() + 15000; while (!await check() && Date.now() < end) await new Promise(resolve => setTimeout(resolve, 20)); expect(await check()).toBe(true); }
function messageText(data: Record<string, unknown>): string { return String(data.content ?? (Array.isArray(data.blocks) ? record(record(data.blocks[0]).text).text : data.text) ?? ""); }
function button(data: Record<string, unknown>): string | undefined {
  if (data.reply_markup) return String(record((record(data.reply_markup).inline_keyboard as unknown[][])[0]![0]).callback_data);
  if (Array.isArray(data.blocks)) { const actions = data.blocks.find(b => record(b).type === "actions"); if (actions) return String(record((record(actions).elements as unknown[])[0]).value); }
  if (Array.isArray(data.components)) return String(record((record(data.components[0]).components as unknown[])[0]).custom_id);
}

it("runs all three real wire adapters through Core attention and restart with exactly six local model requests", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "messaging-live-"))), workspace = join(root, "workspace"), dataDir = join(root, "data"), home = join(root, "home");
  for (const path of [workspace, dataDir, home]) mkdirSync(path, { mode: 0o700 });
  let modelRequests = 0;
  const provider = createServer(async (req, res) => {
    let body = ""; for await (const chunk of req) body += String(chunk); const request = JSON.parse(body); modelRequests++;
    const answered = request.messages.some((m: { role: string }) => m.role === "tool");
    const delta = answered ? { role: "assistant", content: "Verified local result fixture-bot" } : { role: "assistant", tool_calls: [{ index: 0, id: "ask-check", type: "function", function: { name: "question", arguments: JSON.stringify({ question: "Choose the check", options: [{ label: "Proceed" }], allowText: false }) } }] };
    const chunk = (value: unknown, finish: string | null) => ({ id: "fixture", object: "chat.completion.chunk", created: 1, model: "fixture", choices: [{ index: 0, delta: value, finish_reason: finish }] });
    res.writeHead(200, { "content-type": "text/event-stream" });
    for (const value of [chunk(delta, null), chunk({}, answered ? "stop" : "tool_calls"), { id: "fixture", object: "chat.completion.chunk", choices: [], usage: { prompt_tokens: 20, completion_tokens: 6, total_tokens: 26 } }]) res.write(`data: ${JSON.stringify(value)}\n\n`);
    res.end("data: [DONE]\n\n");
  });
  await new Promise<void>(resolve => provider.listen(0, "127.0.0.1", resolve)); const providerPort = (provider.address() as { port: number }).port;
  const models = join(root, "models.yaml"); writeFileSync(models, `version: 1\nproviders:\n  fixture: {name: Fixture, sdk: openai-compatible, api: 'http://127.0.0.1:${providerPort}/v1', env: [FIXTURE_KEY]}\nmodels:\n  fixture/model: {contextWindow: 32000, price: {input: 1, output: 1}, capabilities: {tools: true}}\nroles:\n  default: [fixture/model]\n`);
  const token = randomBytes(32).toString("base64url"), env: NodeJS.ProcessEnv = { ...process.env, HOME: home, USERPROFILE: home, MERMAIDE_CONFIG_DIR: join(home, ".mermaide"), MERMAIDE_MODELS_FILE: models, MERMAIDE_CORE_TOKEN: token, FIXTURE_KEY: "fixture-key", MERMAIDE_TEST: "1", MERMAIDE_KEYCHAIN: "memory" }; delete env.MERMAIDE_DEFAULT_MODEL;
  const child = spawn(process.execPath, [fileURLToPath(new URL("../../src/main.ts", import.meta.url)), "serve", "--handshake", "--workspace", workspace, "--data-dir", dataDir], { env, stdio: ["pipe", "pipe", "pipe"] });
  let output = "", logs = ""; child.stdout.on("data", chunk => { output += String(chunk); }); child.stderr.on("data", chunk => { logs += String(chunk); });
  const egress = new Egress({ auditLog: join(root, "surface-audit"), localOnly: true, dispatcher: new Agent() });
  const owner = new AbortController(); let service: MessagingService | undefined; let peer: Awaited<ReturnType<typeof botPeer>> | undefined;
  try {
    await until(() => output.includes("\n") || child.exitCode !== null); if (!output.includes("\n")) throw new Error("Fixture Core failed: " + logs);
    const ready = Handshake.parse(JSON.parse(output.split("\n")[0]!)), baseUrl = `http://127.0.0.1:${ready.port}`, client = createClient({ baseUrl, token }); await approveFixtureTrust(baseUrl, token);
    const privateSession = await client.call("createSession", { body: { title: "Unrelated IDE canary" } }); expect(privateSession.ok).toBe(true);
    const keychain = new Keychain({ backend: memoryBackend() }), redactor = new Redactor(), store = new SurfaceStore(dataDir, "a".repeat(32)); await keychain.set("messaging:bot", "fixture-bot"); await keychain.set("messaging:app", "fixture-app");
    for (const kind of ["slack", "discord", "telegram"] as const) {
      peer = await botPeer(kind, egress); const target = peer; const before = modelRequests;
      store.configure({ kind, users: [peer.user], tokenRef: "messaging:bot", ...(kind === "slack" ? { appTokenRef: "messaging:app" } : {}), disclose: true });
      const options = { store, signal: owner.signal, secrets: keychain, core: (signal: AbortSignal) => createSurfaceCore(createClient({ baseUrl, token, fetch: companionCoreFetch(baseUrl, signal) })), network: target.network, redact: (text: string) => redactor.redact(text).text, remember: (name: string, value: string) => redactor.remember(name, value), warn: () => {} };
      service = new MessagingService(options); service.start(); await until(target.ready); expect(modelRequests).toBe(before);
      if (kind === "discord") { await until(() => target.gatewayOps.includes(2)); target.disconnect(); await until(() => target.connections() >= 2 && target.gatewayOps.includes(6)); }
      target.emit("new outsider prompt", undefined, true); await new Promise(resolve => setTimeout(resolve, 100)); expect(modelRequests).toBe(before);
      target.emit("new inspect this project"); await until(() => modelRequests === before + 1); await until(() => target.messages.some(m => !!button(m)));
      const pending = await client.call("listSessions", {}); expect(pending.ok).toBe(true); if (!pending.ok) throw new Error("Sessions unavailable");
      const session = pending.value.sessions.find(s => s.title === "Messaging session")!; expect(session.mode).toBe("supervised");
      const old = button(target.messages.find(m => !!button(m))!)!;
      await service.close(); service = new MessagingService(options); service.start(); await until(target.ready);
      target.emit("", old); await new Promise(resolve => setTimeout(resolve, 100)); expect(modelRequests).toBe(before + 1);
      await until(() => target.messages.filter(m => !!button(m)).length >= 2); const fresh = button(target.messages.filter(m => !!button(m)).at(-1)!)!; expect(fresh).not.toBe(old);
      target.emit("", fresh); await until(() => modelRequests === before + 2); await until(() => target.messages.some(m => messageText(m).includes("Core receipt: completed")));
      const result = target.messages.find(m => messageText(m).includes("Core receipt: completed"))!;
      expect(messageText(result)).toContain("Verified local result"); expect(messageText(result)).not.toContain("fixture-bot"); expect(JSON.stringify(target.messages)).not.toContain("Unrelated IDE canary");
      const after = modelRequests; target.emit("status"); await new Promise(resolve => setTimeout(resolve, 100)); expect(modelRequests).toBe(after);
      store.disable(kind); await service.refresh(); await service.close(); service = undefined; await target.close(); peer = undefined;
    }
    expect(modelRequests).toBe(6); expect(readFileSync(join(root, "surface-audit"), "utf8")).not.toContain("fixture-bot"); expect(readFileSync(join(root, "surface-audit"), "utf8")).toContain('"purpose":"messaging:slack"');
    expect(readFileSync(store.stateFile, "utf8")).not.toContain("inspect this project");
  } finally { owner.abort(); await service?.close(); await peer?.close(); await stopChild(child); await egress.close(); provider.closeAllConnections(); await new Promise<void>(resolve => provider.close(() => resolve())); rmSync(root, { recursive: true, force: true }); }
}, 90_000);
