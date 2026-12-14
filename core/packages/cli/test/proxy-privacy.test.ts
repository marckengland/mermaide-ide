import { expect, it } from "vitest";
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PROTOCOL_VERSION, type RunFile } from "@mermaide/protocol";
import { startAttachBroker } from "../src/attach-broker.ts";
import { runFilePath, workspaceHash, writeRunFile } from "../src/runfile.ts";

it.skipIf(process.platform === "win32")("keeps the private Core bearer off environment-configured HTTP proxies", async () => {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "mermaide-proxy-proof-"))), workspace = path.join(root, "workspace"), dataDir = path.join(root, "private"); mkdirSync(workspace); mkdirSync(dataDir, { mode: 0o700 });
  const token = randomBytes(32).toString("base64url"); let run: RunFile, proxyCalls = 0, bearerReachedProxy = false;
  const core = createServer((request, response) => { response.setHeader("content-type", "application/json"); response.end(JSON.stringify(request.url === "/v1/health" ? { healthy: true, version: "proxy-proof", protocol: PROTOCOL_VERSION } : { version: run.version, protocol: run.protocol, pid: run.pid, workspace: run.workspace, workspaceHash: run.workspaceHash, startedAt: run.startedAt })); });
  const proxy = createServer((request, response) => { proxyCalls++; bearerReachedProxy ||= request.headers.authorization === "Bearer " + token; response.writeHead(502, { "content-type": "application/json" }).end('{}'); });
  proxy.on("connect", (_request, socket, head) => { proxyCalls++; socket.write("HTTP/1.1 200 Connection Established\r\n\r\n"); const inspect = (bytes: Buffer) => { bearerReachedProxy ||= bytes.toString().toLowerCase().includes(("authorization: Bearer " + token).toLowerCase()); socket.end("HTTP/1.1 502 Bad Gateway\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}"); }; if (head.length) inspect(head); else socket.once("data", inspect); socket.on("error", () => undefined); });
  const listen = (server: import("node:http").Server) => new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve)); await listen(core); await listen(proxy);
  run = { workspace, workspaceHash: workspaceHash(workspace), port: (core.address() as import("node:net").AddressInfo).port, pid: process.pid, version: "proxy-proof", protocol: PROTOCOL_VERSION, startedAt: new Date().toISOString(), tokenSha256: createHash("sha256").update(token).digest("hex") }; writeRunFile(runFilePath(dataDir, run.workspaceHash), run);
  const broker = await startAttachBroker({ dataDir, run, token });
  try {
    const modulePath = fileURLToPath(new URL("../src/connect.ts", import.meta.url)), proxyUrl = "http://127.0.0.1:" + (proxy.address() as import("node:net").AddressInfo).port;
    const script = `import{connectCore}from${JSON.stringify(modulePath)};try{const core=await connectCore({workspace:process.argv[1],dataDir:process.argv[2],startIfMissing:false});await core.close();console.log('attached');}catch{process.exitCode=2;}`;
    const child = spawn(process.execPath, ["--input-type=module", "-e", script, workspace, dataDir], { env: { ...process.env, NODE_USE_ENV_PROXY: "1", HTTP_PROXY: proxyUrl, HTTPS_PROXY: proxyUrl, ALL_PROXY: proxyUrl, NO_PROXY: "", http_proxy: proxyUrl, https_proxy: proxyUrl, no_proxy: "" }, stdio: ["ignore", "pipe", "pipe"] });
    child.stdout?.resume(); child.stderr?.resume(); const code = await new Promise<number | null>((resolve, reject) => { child.once("exit", resolve); child.once("error", reject); });
    expect({ proxyCalls, bearerReachedProxy }).toEqual({ proxyCalls: 0, bearerReachedProxy: false }); expect(code).toBe(0);
  } finally { await broker.close(); core.closeAllConnections(); proxy.closeAllConnections(); await Promise.all([new Promise<void>((resolve) => core.close(() => resolve())), new Promise<void>((resolve) => proxy.close(() => resolve()))]); rmSync(root, { recursive: true, force: true }); }
});
