import { expect, it } from "vitest";
import { mkdtempSync, mkdirSync, readdirSync, realpathSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { DoctorReport } from "@mermaide/protocol";
it("runs CLI Doctor through real Core metadata without inference, project writes or an orphan Core", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "mermaide-doctor-live-"))), workspace = join(root, "workspace"), home = join(root, "home"), data = join(root, "data"), models = join(root, "models.yaml"), seen: string[] = [];
  mkdirSync(workspace); mkdirSync(home);
  const server = createServer((request, response) => { seen.push(request.method + " " + request.url); response.writeHead(200, { "content-type": "application/json" }).end('{"data":[{"id":"fixture-model"}]}'); });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve)); const port = (server.address() as import("node:net").AddressInfo).port;
  writeFileSync(models, `version: 1\nproviders:\n  fixture: { sdk: openai-compatible, api: "http://127.0.0.1:${port}/v1", env: [DOCTOR_FAKE_KEY] }\n  ollama: { api: "http://127.0.0.1:9/v1" }\n  lmstudio: { api: "http://127.0.0.1:9/v1" }\nmodels:\n  fixture/model: {}\n`);
  const inherited = Object.fromEntries(["PATH", "TMPDIR", "TMP", "TEMP", "SystemRoot", "WINDIR", "COMSPEC", "PATHEXT", "NODE_OPTIONS", "MERMAIDE_KEYCHAIN_PROBE"].flatMap(name => process.env[name] === undefined ? [] : [[name, process.env[name]]]));
  const env: NodeJS.ProcessEnv = { ...inherited, HOME: home, USERPROFILE: home, MERMAIDE_MODELS_FILE: models, MERMAIDE_CONFIG_DIR: join(root, "config"), MERMAIDE_TEST: "1", MERMAIDE_KEYCHAIN: "memory", DOCTOR_FAKE_KEY: "local-fixture-only", NO_PROXY: "127.0.0.1,::1" };
  delete env.MERMAIDE_DEFAULT_MODEL; delete env.MERMAIDE_CORE_TOKEN;
  const child = spawn(process.execPath, [fileURLToPath(new URL("../../src/main.ts", import.meta.url)), "doctor", "--workspace", workspace, "--data-dir", data, "--json"], { env, stdio: ["ignore", "pipe", "pipe"] });
  let stdout = "", stderr = ""; child.stdout.on("data", chunk => { stdout += chunk; }); child.stderr.on("data", chunk => { stderr += chunk; });
  try {
    const code = await new Promise<number | null>((resolve, reject) => { child.once("exit", resolve); child.once("error", reject); });
    const parsed = DoctorReport.safeParse(JSON.parse(stdout || "null")); expect(parsed.success, stderr).toBe(true); if (!parsed.success) throw new Error("Doctor did not return a report.");
    expect(parsed.data.checks.find(check => check.label === "Provider: fixture")).toMatchObject({ status: "pass", code: "ok" });
    expect(code).toBe(parsed.data.checks.some(check => check.status === "fail") || !parsed.data.complete ? 1 : 0);
    expect(seen).toEqual(["GET /v1/models"]); expect(readdirSync(workspace)).toEqual([]);
    expect(!existsSync(join(data, "run")) || readdirSync(join(data, "run")).length === 0).toBe(true);
  } finally { if (child.exitCode === null) child.kill("SIGTERM"); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); rmSync(root, { recursive: true, force: true }); }
}, 45_000);
