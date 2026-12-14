import { randomBytes } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { createServer as httpServer, request as httpRequest } from "node:http";
import { createServer as httpsServer } from "node:https";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createRelay } from "../../../../relay/src/server.ts";
import { createClient, Handshake, Session, CompanionPairResponse, CompanionStatus } from "../../../../core/packages/protocol/src/index.ts";

const repository = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");
const listen = server => new Promise((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", () => resolve(server.address().port)); });
const close = server => new Promise(resolve => { server.closeAllConnections?.(); server.close(() => resolve()); });
const chunk = (delta, finish = null) => ({ id: "qa", object: "chat.completion.chunk", created: 1, model: "model", choices: [{ index: 0, delta, finish_reason: finish }] });

/** Entire fixture is loopback, temporary, memory-keychain-only, and uses a scripted provider. */
export async function startNativeFixture() {
  const root = mkdtempSync(join(tmpdir(), "mermaide-native-companion-")), tls = join(root, "tls"); mkdirSync(tls, { mode: 0o700 });
  const key = join(tls, "qa.key"), cert = join(tls, "qa.crt");
  const generated = spawnSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-keyout", key, "-out", cert, "-subj", "/CN=Mermaide Companion QA", "-addext", "subjectAltName=IP:127.0.0.1", "-addext", "basicConstraints=critical,CA:TRUE"], { stdio: "ignore" });
  if (generated.status !== 0) throw new Error("The isolated TLS fixture could not be created.");
  let calls = 0, pendingOffer;
  const model = httpServer((request, response) => {
    if (request.method !== "POST" || request.url !== "/v1/chat/completions") { response.writeHead(404).end(); return; }
    let size = 0; request.on("data", data => { size += data.length; if (size > 2_000_000) request.destroy(); });
    request.on("end", () => {
      calls++; response.writeHead(200, { "content-type": "text/event-stream" });
      const emit = value => response.write("data: " + JSON.stringify(value) + "\n\n");
      if (calls === 1) { emit(chunk({ role: "assistant", tool_calls: [{ index: 0, id: "native-question", type: "function", function: { name: "question", arguments: JSON.stringify({ question: "Which approach should the fixture use?", options: [], allowText: true }) } }] })); emit(chunk({}, "tool_calls")); }
      else { emit(chunk({ role: "assistant", content: "Native reply received." })); emit(chunk({}, "stop")); }
      emit({ id: "qa", object: "chat.completion.chunk", created: 1, model: "model", choices: [], usage: { prompt_tokens: 10, completion_tokens: 8, total_tokens: 18, prompt_tokens_details: { cached_tokens: 0 } } }); response.end("data: [DONE]\n\n");
    });
  });
  const modelPort = await listen(model), relay = createRelay(); await relay.listen({ host: "127.0.0.1", port: 0 });
  const relayUrl = relay.listeningOrigin;
  const proxy = httpsServer({ key: readFileSync(key), cert: readFileSync(cert) }, (request, response) => {
    const upstream = httpRequest(relayUrl + request.url, { method: request.method, headers: { authorization: request.headers.authorization ?? "", ...(request.headers["content-type"] ? { "content-type": request.headers["content-type"] } : {}) } }, result => { response.writeHead(result.statusCode ?? 502, { "content-type": "application/json" }); result.pipe(response); });
    upstream.on("error", () => { if (!response.headersSent) response.writeHead(502); response.end(); });
    response.on("close", () => upstream.destroy()); request.pipe(upstream);
  });
  const proxyPort = await listen(proxy), origin = `https://127.0.0.1:${proxyPort}`;
  const home = join(root, "home"), workspace = join(root, "workspace"), configDir = join(root, "config"), dataDir = join(root, "data");
  for (const folder of [home, workspace, configDir, dataDir]) mkdirSync(folder, { mode: 0o700 });
  const models = join(configDir, "models.yaml");
  writeFileSync(models, `version: 1\nproviders:\n  fake: { name: Native QA, sdk: openai-compatible, local: true, api: "http://127.0.0.1:${modelPort}/v1" }\nmodels:\n  fake/model: { contextWindow: 32768, maxOutput: 1024, price: { input: 1, output: 1, cacheRead: 0 } }\nroles:\n  default: [fake/model]\n`, { mode: 0o600 });
  const token = randomBytes(32).toString("base64url"), env = { ...process.env, HOME: home, USERPROFILE: home, MERMAIDE_CONFIG_DIR: configDir, MERMAIDE_MODELS_FILE: models, MERMAIDE_CORE_TOKEN: token, MERMAIDE_CA_FILES: cert, MERMAIDE_LOCAL_ONLY: "1", MERMAIDE_DEFAULT_MODEL: "", MERMAIDE_TEST: "1", MERMAIDE_KEYCHAIN: "memory", MERMAIDE_DOGFOOD: "0" };
  delete env.NODE_TLS_REJECT_UNAUTHORIZED;
  const child = spawn(process.execPath, [join(repository, "core/packages/cli/src/main.ts"), "serve", "--handshake", "--workspace", workspace, "--data-dir", dataDir], { env, stdio: ["pipe", "pipe", "pipe"] });
  let stdout = "", stderr = ""; child.stdout.on("data", data => { stdout += data; }); child.stderr.on("data", data => { stderr = (stderr + data).slice(-100_000); });
  const deadline = Date.now() + 15_000;
  while (!stdout.includes("\n") && child.exitCode === null && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 20));
  if (!stdout.includes("\n")) { child.kill("SIGTERM"); await close(proxy); await relay.close(); await close(model); throw new Error("The isolated Core did not become ready."); }
  const handshake = Handshake.parse(JSON.parse(stdout.split("\n")[0])), core = createClient({ baseUrl: `http://127.0.0.1:${handshake.port}`, token });
  const call = async (name, request = {}) => { const result = await core.call(name, request); if (!result.ok) throw new Error(`Fixture Core refused ${name}: ${result.error.code}`); return result.value; };
  const created = Session.parse(await call("createSession", { body: { title: "Native QA session", model: "fake/model", mode: "autopilot" } }));
  const controlToken = randomBytes(32).toString("hex");
  const control = httpsServer({ key: readFileSync(key), cert: readFileSync(cert) }, async (request, response) => {
    if (request.headers.authorization !== "Bearer " + controlToken) { response.writeHead(401).end(); return; }
    try {
      let text = ""; for await (const data of request) { text += data; if (text.length > 8192) throw new Error("Oversized fixture request"); }
      const body = text ? JSON.parse(text) : {}, path = request.url; let value;
      if (request.method === "GET" && path === "/offer") { pendingOffer = CompanionPairResponse.parse(await call("pairCompanion", { body: { relayUrl: origin } })).offer; value = { code: JSON.stringify(pendingOffer), sessionId: created.id }; }
      else if (request.method === "GET" && path === "/status") { const status = CompanionStatus.parse(await call("getCompanion")); value = { status, calls, sessionId: created.id }; }
      else if (request.method === "POST" && path === "/confirm") { const status = CompanionStatus.parse(await call("getCompanion")); if (!pendingOffer || status.state !== "pending" || body.fingerprint !== status.device?.fingerprint) throw new Error("Fixture fingerprint mismatch"); value = await call("confirmCompanion", { body: { routeId: pendingOffer.routeId, fingerprint: body.fingerprint, approved: true } }); }
      else if (request.method === "POST" && path === "/handoff") value = await call("handoffCompanion", { body: { sessionId: created.id } });
      else if (request.method === "POST" && path === "/revoke") value = await call("revokeCompanion");
      else { response.writeHead(404).end(); return; }
      response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(value));
    } catch { response.writeHead(500, { "content-type": "application/json" }).end('{"error":"The isolated fixture operation failed."}'); }
  });
  const controlPort = await listen(control), manifest = join(root, "CompanionFixture.json");
  writeFileSync(manifest, JSON.stringify({ origin: `https://127.0.0.1:${controlPort}`, token: controlToken }) + "\n", { mode: 0o600 });
  return { root, cert, manifest, async close() {
    await close(control); child.kill("SIGTERM");
    await Promise.race([new Promise(resolve => child.once("exit", resolve)), new Promise(resolve => setTimeout(() => { if (child.exitCode === null) child.kill("SIGKILL"); resolve(); }, 5000))]);
    await close(proxy); await relay.close(); await close(model);
    writeFileSync(join(root, "core.log"), stderr, { mode: 0o600 });
  } };
}
