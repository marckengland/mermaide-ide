import { afterEach, expect, it } from "vitest";
import { createServer } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { stripVTControlCharacters } from "node:util";
import { setTimeout as pause } from "node:timers/promises";
import { loadPty } from "@mermaide/tools";
import { connectCore, type ConnectedCore } from "../src/connect.ts";
import { readRunFile, runFilePath, workspaceHash } from "../src/runfile.ts";
const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });
async function until(check: () => boolean | Promise<boolean>, description: string, timeout = 10_000) { const end = Date.now() + timeout; while (Date.now() < end) { if (await check()) return; await pause(25); } throw new Error("Timed out waiting for " + description); }
it.skipIf(process.platform === "win32")("runs real terminal chat, slash menus, permission denial/approval, cancellation and clean disconnect", async () => {
  let requests = 0;
  const chunk = (delta: unknown, finish: string | null = null) => ({ id: "terminal", object: "chat.completion.chunk", created: 1, model: "model", choices: [{ index: 0, delta, finish_reason: finish }] });
  const server = createServer((request, response) => {
    let input = ""; request.on("data", (data) => input += data); request.on("end", () => {
      requests++; const body = JSON.parse(input), last = body.messages.at(-1), prompt = JSON.stringify(last?.content ?? ""); response.writeHead(200, { "content-type": "text/event-stream" });
      const send = (event: unknown) => response.write("data: " + JSON.stringify(event) + "\n\n");
      if (last?.role === "tool") send(chunk({ content: JSON.stringify(last.content).includes("denied") || JSON.stringify(last.content).includes("Denied") ? "Tool denied safely." : "Write completed." }));
      else if (prompt.includes("write")) send(chunk({ tool_calls: [{ index: 0, id: "write_" + requests, type: "function", function: { name: "write", arguments: JSON.stringify({ path: "result.txt", content: "terminal change\n" }) } }] }, "tool_calls"));
      else if (prompt.includes("wait forever")) { send(chunk({ content: "Waiting for cancellation." })); return; }
      else send(chunk({ content: "Hello terminal." }));
      send(chunk({}, "stop")); send({ id: "terminal", object: "chat.completion.chunk", choices: [], usage: { prompt_tokens: 20, completion_tokens: 5, total_tokens: 25 } }); response.end("data: [DONE]\n\n");
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve)); cleanups.push(() => { server.closeAllConnections(); return new Promise<void>((resolve) => server.close(() => resolve())); });
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "mermaide-terminal-"))); cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const workspace = path.join(root, "workspace"), home = path.join(root, "home"), dataDir = path.join(root, "private"), models = path.join(root, "models.yaml"); mkdirSync(workspace); mkdirSync(home);
  writeFileSync(models, `version: 1\nproviders:\n  fake: { name: Fake, sdk: openai-compatible, api: "http://127.0.0.1:${(server.address() as import("node:net").AddressInfo).port}/v1", env: [FAKE_API_KEY] }\nmodels:\n  fake/model: { price: { input: 2, output: 8 } }\nroles:\n  default: [fake/model]\n`);
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, USERPROFILE: home, MERMAIDE_CONFIG_DIR: path.join(home, ".mermaide"), MERMAIDE_MODELS_FILE: models, MERMAIDE_TEST: "1", MERMAIDE_KEYCHAIN: "memory", MERMAIDE_SANDBOX: "off", FAKE_API_KEY: "synthetic-terminal-key", TERM: "xterm-256color", CI: "false", NODE_NO_WARNINGS: "1" }; delete env.MERMAIDE_CORE_TOKEN;
  const terminal = loadPty().spawn(process.execPath, [fileURLToPath(new URL("../src/main.ts", import.meta.url)), "chat", "--workspace", workspace, "--data-dir", dataDir], { name: "xterm-256color", cols: 110, rows: 36, cwd: workspace, env });
  let output = "", exited = false, exitCode: number | undefined; terminal.onData((data) => output += data); terminal.onExit((event) => { exited = true; exitCode = event.exitCode; }); cleanups.push(async () => { if (!exited) { terminal.kill(); await until(() => exited, "terminal cleanup", 6000); } });
  await until(() => stripVTControlCharacters(output).includes("Mermaide"), "terminal header").catch((error: Error) => { throw new Error(error.message + "\nTerminal output:\n" + stripVTControlCharacters(output)); });
  const core: ConnectedCore = await connectCore({ workspace, dataDir, startIfMissing: false }); cleanups.push(() => core.close());
  const firstDraftScreen = output.length; terminal.write("hello");
  await until(() => stripVTControlCharacters(output.slice(firstDraftScreen)).includes("> hello"), "typed prompt");
  terminal.write("\r"); await until(() => stripVTControlCharacters(output).includes("Hello terminal."), "streamed model response").catch((error: Error) => { throw new Error(error.message + "\nRequests: " + requests + "\nScreen:\n" + stripVTControlCharacters(output).slice(-8000)); });
  terminal.write("/mo"); await until(() => stripVTControlCharacters(output).includes("/model") && output.includes("builtin"), "slash completion"); terminal.write("\u001b"); await pause(75);
  const firstPermissionScreen = output.length; terminal.write("please write\r");
  let attention = await core.client.call("listAttention", { query: {} }); await until(async () => { attention = await core.client.call("listAttention", { query: {} }); return attention.ok && attention.value.attention.some((card) => card.kind === "permission"); }, "permission ask").catch((error: Error) => { throw new Error(error.message + "\nRequests: " + requests + "\nScreen:\n" + stripVTControlCharacters(output).slice(-8000)); });
  if (!attention.ok) throw new Error("Attention unavailable."); const deny = attention.value.attention.find((card) => card.kind === "permission")!; await until(() => stripVTControlCharacters(output.slice(firstPermissionScreen)).includes("Answer>"), "permission UI"); terminal.write(String(deny.options.findIndex((option) => option.id === "deny") + 1) + "\r");
  await until(() => stripVTControlCharacters(output).includes("Tool denied safely."), "denied tool feedback"); expect(existsSync(path.join(workspace, "result.txt"))).toBe(false);
  const secondPermissionScreen = output.length; terminal.write("write again"); await until(() => /(?:^|[\r\n])> write again(?:[\r\n]|$)/.test(stripVTControlCharacters(output.slice(secondPermissionScreen))), "second prompt ready"); terminal.write("\r"); await until(async () => { attention = await core.client.call("listAttention", { query: {} }); return attention.ok && attention.value.attention.some((card) => card.kind === "permission" && card.id !== deny.id); }, "second permission ask");
  if (!attention.ok) throw new Error("Attention unavailable."); const allow = attention.value.attention.find((card) => card.kind === "permission" && card.id !== deny.id)!; await until(() => stripVTControlCharacters(output.slice(secondPermissionScreen)).includes("Answer>"), "second permission UI"); terminal.write(String(allow.options.findIndex((option) => option.id === "allow") + 1) + "\r");
  await until(() => existsSync(path.join(workspace, "result.txt")), "approved write"); expect(readFileSync(path.join(workspace, "result.txt"), "utf8")).toBe("terminal change\n"); await until(() => stripVTControlCharacters(output).includes("Write completed."), "completed write response");
  terminal.write("wait forever\r"); await until(() => stripVTControlCharacters(output).includes("Waiting for cancellation."), "active streamed turn").catch((error: Error) => { throw new Error(error.message + "\nRequests: " + requests + "\nScreen:\n" + stripVTControlCharacters(output).slice(-8000)); }); terminal.write("\u0003");
  await until(async () => { const sessions = await core.client.call("listSessions", {}); if (!sessions.ok) return false; const turns = await core.client.call("listTurns", { params: { id: sessions.value.sessions[0]!.id } }); return turns.ok && turns.value.turns.at(-1)?.state === "interrupted"; }, "Core cancellation");
  terminal.write("\u0004"); await until(() => exited, "clean TUI disconnect"); expect(exitCode).toBe(0); await until(() => readRunFile(runFilePath(dataDir, workspaceHash(workspace))) === undefined, "owned Core shutdown");
}, 30_000);
