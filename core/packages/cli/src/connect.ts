import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { realpathSync } from "node:fs";
import path from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { createClient, Handshake, PROTOCOL_VERSION, RunFile, type CoreClient, type SessionId } from "@mermaide/protocol";
import { requestAttachCredentials } from "./attach-broker.ts";
import { coreFetch } from "./core-http.ts";
import { readAttachRunFile } from "./discovery.ts";
export { readAttachRunFile } from "./discovery.ts";

export interface CoreLaunch { readonly executable: string; readonly args: readonly string[]; readonly env?: NodeJS.ProcessEnv; readonly serveArgs?: readonly string[] }
export interface ConnectedCore { readonly transport?:{readonly port:number;readonly hostPort:number};readonly client: CoreClient; readonly run: RunFile; readonly token: string; readonly owned: boolean; readonly signal: AbortSignal; close(): Promise<void> }
interface Input { readonly workspace: string; readonly dataDir: string; readonly sessionId?: SessionId; readonly startIfMissing: boolean; readonly exclusive?: boolean; readonly signal?: AbortSignal; readonly launch?: CoreLaunch }
const START_TIMEOUT = 30_000;
function alive(pid: number): boolean { try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === "EPERM"; } }
function sameRun(a: RunFile, b: RunFile): boolean { return JSON.stringify(a) === JSON.stringify(b); }
async function waitExit(child: ChildProcess, milliseconds: number): Promise<boolean> {
  if (child.exitCode !== null || child.signalCode !== null) return true;
  return new Promise((resolve) => { const done = (exited: boolean) => { clearTimeout(timer); child.removeListener("exit", exit); resolve(exited); }; const exit = () => done(true); const timer = setTimeout(() => done(false), milliseconds); child.once("exit", exit); });
}
async function stopChild(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  child.stdin?.end();
  if (await waitExit(child, 5000)) return;
  child.kill("SIGKILL");
  if (!(await waitExit(child, 1000))) throw new Error("The CLI-owned Core did not confirm shutdown.");
}
async function startCore(input: Input, signal: AbortSignal): Promise<ChildProcess | undefined> {
  if (!input.launch) throw new Error("No Core is running and no Core launcher was supplied.");
  const token = randomBytes(32).toString("base64url"), env = { ...process.env, ...input.launch.env };
  delete env.MERMAIDE_CORE_TOKEN; delete env.ELECTRON_RUN_AS_NODE;
  const child = spawn(input.launch.executable, [...input.launch.args, "serve", "--workspace", input.workspace, "--data-dir", input.dataDir, "--port", "0", "--handshake", "--token-fd", "3", ...(input.launch.serveArgs ?? [])], { env, stdio: ["pipe", "pipe", "pipe", "pipe"], windowsHide: true });
  child.stdin?.on("error", () => undefined); child.stderr?.resume();
  const descriptor = child.stdio[3] as import("node:stream").Writable;
  descriptor.on("error", () => undefined); descriptor.end(token + "\n");
  try {
    return await new Promise((resolve, reject) => {
      let stdout = "", done = false;
      const finish = (error?: Error, running?: ChildProcess) => { if (done) return; done = true; clearTimeout(timer); signal.removeEventListener("abort", abort); child.removeListener("exit", exit); if (error) reject(error); else resolve(running); };
      const abort = () => finish(new Error("Core startup cancelled."));
      const exit = (code: number | null) => code === 3 ? finish() : finish(new Error("The Core exited before its handshake (code " + code + ")."));
      const timer = setTimeout(() => finish(new Error("The Core did not complete startup within 30 seconds.")), START_TIMEOUT);
      signal.addEventListener("abort", abort, { once: true });
      child.once("error", () => finish(new Error("The Core executable could not be started."))); child.once("exit", exit);
      child.stdout?.on("data", (chunk: Buffer) => {
        if (done) return; stdout += chunk.toString("utf8");
        if (stdout.length > 16_384) { finish(new Error("The Core handshake exceeds its limit.")); return; }
        const newline = stdout.indexOf("\n"); if (newline < 0) return;
        try { const handshake = Handshake.parse(JSON.parse(stdout.slice(0, newline))); if (handshake.pid !== child.pid) throw new Error(); if (handshake.protocol !== PROTOCOL_VERSION) throw new Error("The Core protocol is incompatible."); finish(undefined, child); } catch { finish(new Error("The Core returned an invalid or incompatible handshake.")); }
      });
      if (signal.aborted) abort();
    });
  } catch (error) { await stopChild(child); throw error; }
}
export async function connectCore(input: Input): Promise<ConnectedCore> {
  if (process.platform === "win32") throw new Error("Private Core attachment on Windows is unavailable until named-pipe privacy is verified.");
  input.signal?.throwIfAborted();
  const controller = new AbortController(), signal = input.signal ? AbortSignal.any([input.signal, controller.signal]) : controller.signal;
  const workspace = realpathSync.native(path.resolve(input.workspace)); let child: ChildProcess | undefined;
  try {
    let run = readAttachRunFile({ workspace, dataDir: input.dataDir });
    if (input.exclusive && run && alive(run.pid)) throw new Error("CI run requires exclusive Core ownership; a Core is already running for this workspace.");
    if (!run || !alive(run.pid)) {
      if (!input.startIfMissing) throw new Error("No Core is running for this workspace. Start mermaide chat, or reopen the IDE.");
      const allowDaemon = !input.exclusive && !input.launch?.serveArgs?.includes("--diagnostics-only");
      const daemon = allowDaemon ? await (await import("./daemon/control.ts")).ensureInstalledDaemon({ workspace, dataDir: input.dataDir }) : false;
      if (!daemon) child = await startCore({ ...input, workspace }, signal);
      if (input.exclusive && !child) throw new Error("CI run lost exclusive Core ownership to another process.");
      const until = Date.now() + START_TIMEOUT;
      do { signal.throwIfAborted(); run = readAttachRunFile({ workspace, dataDir: input.dataDir }); if (run && alive(run.pid)) break; await pause(50, undefined, { signal }); } while (Date.now() < until);
      if (!run || !alive(run.pid)) throw new Error("The workspace Core did not become available.");
    }
    if (run.protocol !== PROTOCOL_VERSION) throw new Error("Core protocol " + run.protocol + " is incompatible; this CLI requires " + PROTOCOL_VERSION + ".");
    if (child && run.pid !== child.pid) throw new Error("The Core launch identity changed before attachment.");
    const credentials = await requestAttachCredentials({ dataDir: input.dataDir, run, signal });
    const confirmed = readAttachRunFile({ workspace, dataDir: input.dataDir });
    if (!confirmed || !sameRun(confirmed, run)) throw new Error("The Core restarted during authentication; retry attachment.");
    const client = createClient({ baseUrl: "http://127.0.0.1:" + run.port, token: credentials.token, fetch: coreFetch({ port: run.port, token: credentials.token, signal }) });
    const health = await client.call("health", {});
    if (!health.ok || health.value.protocol !== PROTOCOL_VERSION || health.value.version !== run.version) throw new Error("The authenticated Core health/protocol did not match discovery.");
    const status = await client.call("coreStatus", {});
    if (!status.ok || status.value.pid !== run.pid || status.value.workspaceHash !== run.workspaceHash || status.value.workspace !== workspace || status.value.startedAt !== run.startedAt || status.value.protocol !== run.protocol || status.value.version !== run.version) throw new Error("The authenticated Core identity did not match this workspace launch.");
    if (input.sessionId) { const session = await client.call("getSession", { params: { id: input.sessionId } }); if (!session.ok) throw new Error("The requested session is unavailable in this workspace."); }
    let closing: Promise<void> | undefined;
    return { client, run, token: credentials.token, signal, owned: child !== undefined, close: () => closing ??= (async () => { controller.abort(); if (child) await stopChild(child); })() };
  } catch (error) { controller.abort(); if (child) await stopChild(child); throw error; }
}
