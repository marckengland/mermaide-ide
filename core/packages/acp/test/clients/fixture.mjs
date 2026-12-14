// Starts only a temporary workspace, a fake provider, and a memory-keychain Core.
import { createServer } from "node:http";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { connectCore } from "../../../cli/src/connect.ts";
import { approveFixtureTrust } from "../../../cli/test/fixture-trust.ts";

process.umask(0o077);
const root = realpathSync(mkdtempSync(join(tmpdir(), "mermaide-acp-clients-")));
const workspace = join(root, "workspace"), home = join(root, "home"), dataDir = join(root, "data"), models = join(root, "models.yaml");
for (const directory of [workspace, home, join(workspace, ".mermaide")]) mkdirSync(directory, { recursive: true, mode: 0o700 });
writeFileSync(join(workspace, ".mermaide", "permissions.yaml"), "version: 1\ndefaults: { read: allow, write: ask, shell: ask, network: ask }\n");
const server = createServer((request, response) => {
  let text = "";
  request.on("data", (bytes) => { text += bytes.toString(); if (text.length > 4 * 1024 * 1024) request.destroy(); });
  request.on("end", () => {
    let body; try { body = JSON.parse(text); } catch { response.writeHead(400).end(); return; }
    const user = JSON.stringify(body.messages?.filter((message) => message.role === "user").at(-1)?.content ?? "");
    response.writeHead(200, { "content-type": "text/event-stream" });
    if (user.includes("hold-acp-smoke")) { response.write(": waiting for client cancellation\n\n"); return; }
    const tool = user.includes("permission-acp-smoke") && !body.messages?.some((message) => message.role === "tool" && message.tool_call_id === "acp-write");
    const delta = tool ? { role: "assistant", tool_calls: [{ index: 0, id: "acp-write", type: "function", function: { name: "write", arguments: JSON.stringify({ path: "acp-client.txt", content: "ACP client conformance fixture\n" }) } }] } : { role: "assistant", content: "ACP fixture reply" };
    const chunk = (delta, reason) => ({ id: "c", object: "chat.completion.chunk", created: 1, model: "m", choices: [{ index: 0, delta, finish_reason: reason }] });
    const finish = { ...chunk({}, tool ? "tool_calls" : "stop"), usage: { prompt_tokens: 20, completion_tokens: 4, total_tokens: 24, prompt_tokens_details: { cached_tokens: 0 } } };
    for (const event of [chunk(delta, null), finish]) response.write("data: " + JSON.stringify(event) + "\n\n");
    response.end("data: [DONE]\n\n");
  });
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
writeFileSync(models, `version: 1
providers:
  fake: { name: Fake, sdk: openai-compatible, api: "http://127.0.0.1:${server.address().port}/v1", env: [FAKE_API_KEY] }
models:
  fake/model: { contextWindow: 10000, price: { input: 1, output: 1 } }
roles:
  default: [fake/model]
`);
const main = fileURLToPath(new URL("../../../../dist/mermaide.mjs", import.meta.url));
const env = { ...process.env, HOME: home, USERPROFILE: home, MERMAIDE_CONFIG_DIR: join(home, ".mermaide"), MERMAIDE_MODELS_FILE: models, MERMAIDE_TEST: "1", MERMAIDE_KEYCHAIN: "memory", MERMAIDE_SANDBOX: "off", FAKE_API_KEY: "test-only" };
delete env.MERMAIDE_DEFAULT_MODEL;
const core = await connectCore({ workspace, dataDir, startIfMissing: true, launch: { executable: process.execPath, args: [main], env } });
await approveFixtureTrust("http://127.0.0.1:" + core.run.port, core.token);
const publicEnv = Object.fromEntries(["HOME", "USERPROFILE", "MERMAIDE_CONFIG_DIR", "MERMAIDE_MODELS_FILE", "MERMAIDE_TEST", "MERMAIDE_KEYCHAIN", "MERMAIDE_SANDBOX"].map((key) => [key, env[key]]));
writeFileSync(join(root, "launch.json"), JSON.stringify({ node: process.execPath, main, workspace, dataDir, env: publicEnv }), { mode: 0o600 });
console.log(JSON.stringify({ fixture: root, workspace, command: process.execPath, args: [join(dirname(fileURLToPath(import.meta.url)), "record.mjs"), root, "zed"] }, null, 2));
let closing = false;
for (const signal of ["SIGINT", "SIGTERM"]) process.once(signal, async () => { if (closing) return; closing = true; await core.close(); server.closeAllConnections(); server.close(() => process.exit(0)); });
