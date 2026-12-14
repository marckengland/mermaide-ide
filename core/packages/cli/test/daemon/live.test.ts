import { expect, it } from "vitest";
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer } from "node:http";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { CoreBridge } from "../../../../../extensions/mermaide/src/bridge/bridge.ts";
import { connectCore } from "../../src/connect.ts";
import { readInstallation } from "../../src/daemon/service.ts";
const execute = promisify(execFile);
it.skipIf(process.platform !== "darwin")("runs the same Core under a real temporary user service and preserves history after client detach", async () => {
 const root = realpathSync(mkdtempSync(join(tmpdir(), "md-daemon-"))), home = join(root, "home"), workspace = join(root, "workspace"), dataDir = join(root, "data"), entry = fileURLToPath(new URL("../../src/main.ts", import.meta.url));
 for (const directory of [home, workspace]) mkdirSync(directory, { mode: 0o700 });
 let requests = 0, release!: () => void; const finished = new Promise<void>(resolve => { release = resolve; });
 const provider = createServer((request, response) => { request.resume(); request.on("end", async () => {
  if (request.method === "GET") { response.writeHead(200, { "content-type": "application/json" }).end('{"data":[{"id":"model"}]}'); return; }
  requests++; await finished;
  const chunk = (delta: object, finish_reason: string | null) => ({ id: "fixture", object: "chat.completion.chunk", created: 1, model: "model", choices: [{ index: 0, delta, finish_reason }] });
  response.writeHead(200, { "content-type": "text/event-stream" }); response.write("data: " + JSON.stringify(chunk({ role: "assistant", content: "Finished with no client window." }, null)) + "\n\n"); response.write("data: " + JSON.stringify(chunk({}, "stop")) + "\n\n"); response.end("data: [DONE]\n\n");
 }); });
 await new Promise<void>(resolve => provider.listen(0, "127.0.0.1", resolve));
 const models = join(root, "models.yaml"), port = (provider.address() as import("node:net").AddressInfo).port;
 writeFileSync(models, `version: 1\nproviders:\n  fixture: { sdk: openai-compatible, local: true, api: "http://127.0.0.1:${port}/v1" }\n  ollama: { api: "http://127.0.0.1:${port}/v1" }\n  lmstudio: { api: "http://127.0.0.1:${port}/v1" }\nmodels:\n  fixture/model: { contextWindow: 8192, price: { input: 0, output: 0 } }\nroles:\n  default: [fixture/model]\n`);
 const env: NodeJS.ProcessEnv = { PATH: process.env.PATH, HOME: home, MERMAIDE_TEST: "1", MERMAIDE_LOCAL_ONLY: "1", MERMAIDE_LOCAL_ONLY_ALLOW: "example.invalid,other.invalid", MERMAIDE_KEYCHAIN: "memory", MERMAIDE_CONFIG_DIR: join(home, ".mermaide"), MERMAIDE_MODELS_FILE: models };
 const command = async (action: string) => JSON.parse((await execute(process.execPath, [entry, "daemon", action, "--workspace", workspace, "--data-dir", dataDir, "--json"], { env, timeout: 40000, maxBuffer: 65536 })).stdout);
 let bridge: CoreBridge | undefined;
 let core: Awaited<ReturnType<typeof connectCore>> | undefined;
 try {
  const installed = await command("install"); expect(installed.installed).toBe(true);
  const plan = readInstallation({ workspace, dataDir }); expect(plan).toBeDefined(); expect(readFileSync(plan!.file, "utf8")).not.toContain("MERMAIDE_CORE_TOKEN");
  const [started, concurrent] = await Promise.all([command("start"), command("start")]); expect(started.running).toBe(true); expect(concurrent.running).toBe(true); expect(concurrent.pid).toBe(started.pid);
  core = await connectCore({ workspace, dataDir, startIfMissing: false }); const pid = core.run.pid; expect(core.owned).toBe(false); expect(core.run.owner).toBe("daemon");
  await expect(connectCore({ workspace, dataDir, startIfMissing: true, exclusive: true, launch: { executable: process.execPath, args: [entry], env } })).rejects.toThrow(/exclusive|running/i);
  const session = await core.client.call("createSession", { body: { model: "fixture/model" } }); expect(session.ok).toBe(true); if (!session.ok) throw new Error("Session unavailable");
  const queued = await core.client.call("createTurn", { params: { id: session.value.id }, body: { prompt: "Finish this accepted work after the client leaves." } }); expect(queued.ok).toBe(true); if (!queued.ok) throw new Error("Turn not accepted");
  const requested = Date.now() + 15000; while (requests === 0 && Date.now() < requested) await new Promise(resolve => setTimeout(resolve, 25)); expect(requests).toBe(1);
  await core.close(); core = undefined;
  expect((await command("status")).pid).toBe(pid);
  bridge = new CoreBridge({ launch: { node: process.execPath, entry: [entry], workspace, dataDir, env }, onLog: () => {} }); bridge.start();
  const until = Date.now() + 15000; while (!["healthy", "failed"].includes(bridge.state.kind) && Date.now() < until) await new Promise(resolve => setTimeout(resolve, 25));
  expect(bridge.state.kind).toBe("healthy"); expect(bridge.pid).toBe(pid);
  let offlineRan = false; await expect(bridge.maintenance(async () => { offlineRan = true; })).rejects.toThrow(/daemon/i); expect(offlineRan).toBe(false);
  expect((await bridge.call("createSession", { body: {} })).ok).toBe(true);
  await bridge.dispose(); bridge = undefined; release();
  core = await connectCore({ workspace, dataDir, startIfMissing: false });
  const completed = Date.now() + 15000; let state = ""; while (Date.now() < completed) { const turn = await core.client.call("getTurn", { params: { id: queued.value.id } }); if (turn.ok) state = turn.value.state; if (["completed", "failed", "interrupted"].includes(state)) break; await new Promise(resolve => setTimeout(resolve, 25)); }
  expect(state).toBe("completed"); expect(requests).toBe(1); await core.close(); core = undefined;

  expect((await command("status")).pid).toBe(pid);

  core = await connectCore({ workspace, dataDir, startIfMissing: false }); expect((await core.client.call("getSession", { params: { id: session.value.id } })).ok).toBe(true); await core.close(); core = undefined;
  bridge = new CoreBridge({ launch: { node: process.execPath, entry: [entry], workspace, dataDir, env }, onLog: () => {}, restartDelay: () => 100 }); bridge.start();
  const attached = Date.now() + 15000; while (bridge.state.kind !== "healthy" && Date.now() < attached) await new Promise(resolve => setTimeout(resolve, 25)); expect(bridge.pid).toBe(pid);
  const changed = await bridge.call("putNetworkMode", { body: { localOnly: true, allowHosts: ["example.invalid"] } }); expect(changed.ok).toBe(true);
  process.kill(pid, "SIGKILL");
  const recovered = Date.now() + 20000; while ((bridge.state.kind !== "healthy" || bridge.pid === pid) && Date.now() < recovered) await new Promise(resolve => setTimeout(resolve, 50));
  expect(bridge.state.kind).toBe("healthy"); expect(bridge.pid).not.toBe(pid); const mode = await bridge.call("getNetworkMode", {}); expect(mode).toMatchObject({ ok: true, value: { localOnly: true, allowHosts: ["example.invalid"] } });
  await command("stop"); expect((await command("status")).running).toBe(false);
  const stopped = Date.now() + 15000; while (bridge.state.kind !== "failed" && Date.now() < stopped) await new Promise(resolve => setTimeout(resolve, 25)); expect(bridge.state.kind).toBe("failed");
  await expect(connectCore({ workspace, dataDir, startIfMissing: true, launch: { executable: process.execPath, args: [entry] } })).rejects.toThrow(/stopped/i);
  const exclusive = await connectCore({ workspace, dataDir, startIfMissing: true, exclusive: true, launch: { executable: process.execPath, args: [entry], env } }); expect(exclusive.owned).toBe(true); expect(exclusive.run.owner).toBeUndefined(); await exclusive.close(); expect((await command("status")).running).toBe(false);
  const before = requests; const doctor = await execute(process.execPath, [entry, "doctor", "--workspace", workspace, "--data-dir", dataDir, "--json"], { env, timeout: 40000 }); expect(JSON.parse(doctor.stdout).checks.length).toBeGreaterThan(0); expect(requests).toBe(before); expect((await command("status")).running).toBe(false);
  await bridge.dispose(); bridge = undefined;
  await command("start"); core = await connectCore({ workspace, dataDir, startIfMissing: false }); expect(core.run.pid).not.toBe(pid); expect((await core.client.call("getSession", { params: { id: session.value.id } })).ok).toBe(true); await core.close(); core = undefined;
  await command("uninstall"); expect((await command("status")).installed).toBe(false); await command("uninstall");
 } finally { await bridge?.dispose(); await core?.close(); release(); await command("uninstall"); await new Promise<void>(resolve => provider.close(() => resolve())); rmSync(root, { recursive: true, force: true }); }
}, 120_000);
