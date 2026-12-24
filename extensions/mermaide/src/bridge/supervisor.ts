import {assertServiceSettings, DaemonSettingsError} from "../../../../core/packages/cli/src/daemon/compatibility.ts";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { connectCore, type ConnectedCore } from "../../../../core/packages/cli/src/connect.ts";
import { defaultDataDir, readAttachRunFile, runFilePath, workspaceHash } from "../../../../core/packages/cli/src/discovery.ts";
import { readInstallation } from "../../../../core/packages/cli/src/daemon/service.ts";
import { ensureInstalledDaemon } from "../../../../core/packages/cli/src/daemon/control.ts";
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createClient, Handshake, PROTOCOL_VERSION, type CoreClient, type CoreState } from "@mermaide/protocol";
import { restartDelayMs, STABLE_AFTER_MS } from "./backoff.ts";

/** Exit codes from `mermaide serve` that a restart can't fix (see core/packages/cli/src/main.ts). */
const EXIT_USAGE = 2;
const EXIT_ALREADY_RUNNING = 3;
export const HANDSHAKE_TIMEOUT_MS = 15_000;
/** The `failed` reason when another window's Core already serves this folder. */
export const ALREADY_RUNNING_REASON = "Another Mermaide Core is already running for this folder";
const STOP_GRACE_MS = 5_000;

export interface CoreLaunch {
  /** Remote extension hosts must never start a competing client-owned Core. */
  readonly daemonOnly?:boolean;
  /** The Node binary that runs the Core. */
  readonly node: string;
  /** Arguments before `serve`: the Core entry point, plus any Node flags. */
  readonly entry: readonly string[];
  readonly workspace: string;
  readonly dataDir?: string;
  /** Extra environment; a function is called at each spawn, so a restart sees current settings. */
  readonly env?: NodeJS.ProcessEnv | (() => NodeJS.ProcessEnv);
}

export interface RunningCore {
  readonly daemon?: boolean;
  readonly handshake: Handshake;
  readonly baseUrl: string;
  readonly token: string;
  readonly client: CoreClient;
}

export interface SupervisorOptions {
  readonly launch: CoreLaunch;
  readonly onState: (state: CoreState) => void;
  readonly onReady: (core: RunningCore) => void;
  /** Core stderr (its structured logs), line by line. */
  readonly onLog: (line: string) => void;
  readonly restartDelay?: (attempt: number) => number;
  readonly stableAfterMs?: number;
  /** How long `stop()` waits for a graceful exit before it force-kills the Core. */
  readonly stopGraceMs?: number;
}

/**
 * Starts the bundled Core with a fresh 256-bit token, waits for its handshake, and restarts it
 * with backoff when it dies. The token only ever lives in this process and the Core's
 * environment; the Core drops it from its environment on start.
 */
export class CoreSupervisor {
  readonly #options: SupervisorOptions;
  readonly #restartDelay: (attempt: number) => number;
  readonly #stableAfterMs: number;
  readonly #stopGraceMs: number;
  #child: ChildProcess | undefined;
  #attached: ConnectedCore | undefined;
  #attachmentTimer: NodeJS.Timeout | undefined;
  #generation = 0;
  #core: RunningCore | undefined;
  #attempt = 0;
  #stableTimer: NodeJS.Timeout | undefined;
  #restartTimer: NodeJS.Timeout | undefined;
  #stopping = false;
  #state: CoreState = { kind: "stopped" };

  constructor(options: SupervisorOptions) {
    this.#options = options;
    this.#restartDelay = options.restartDelay ?? restartDelayMs;
    this.#stableAfterMs = options.stableAfterMs ?? STABLE_AFTER_MS;
    this.#stopGraceMs = options.stopGraceMs ?? STOP_GRACE_MS;
  }

  get state(): CoreState {
    return this.#state;
  }

  get core(): RunningCore | undefined {
    return this.#core;
  }

  get pid(): number | undefined {
    return this.#attached?.run.pid ?? this.#child?.pid;
  }

  start(): void {
    if (this.#child || this.#attached) return;
    this.#stopping = false;
    const { launch } = this.#options;
    const input = { workspace: launch.workspace, dataDir: launch.dataDir ?? defaultDataDir() };
    try {
      if(launch.daemonOnly){const plan=readInstallation(input);if(plan){const env=typeof launch.env==="function"?launch.env():launch.env;assertServiceSettings(plan,{...process.env,...env});}void this.#attach(input,false,++this.#generation);return;}
      if (process.platform !== "win32" && existsSync(launch.workspace)) {
        const installed = readInstallation(input);
        const run = existsSync(join(input.dataDir, "run")) && existsSync(runFilePath(input.dataDir, workspaceHash(input.workspace))) ? readAttachRunFile(input) : undefined;
        if (installed || run?.owner === "daemon") { void this.#attach(input, installed !== undefined, ++this.#generation); return; }
      }
    } catch (error) {
      const reason = error instanceof DaemonSettingsError ? error.message : "Daemon discovery is unavailable or its private installation changed.";
      this.#options.onLog("[supervisor] " + reason);
      this.#setState({ kind: "failed", reason });
      return;
    }
    this.#spawn();
  }

  /** Restart now (a user command), resetting the backoff. */
  async restart(): Promise<void> {
    await this.stop();
    this.#attempt = 0;
    this.start();
  }

  /**
   * Close the Core's stdin (its graceful stop, on every OS), then force-kill it after a grace
   * period. Resolves once the process is gone.
   */
  async stop(): Promise<void> {
    this.#stopping = true;
    this.#generation++;
    clearTimeout(this.#attachmentTimer);
    const attached = this.#attached; this.#attached = undefined; await attached?.close();
    clearTimeout(this.#restartTimer);
    clearTimeout(this.#stableTimer);
    const child = this.#child;
    this.#core = undefined;
    if (child && child.exitCode === null && child.signalCode === null) {
      const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
      this.#askToStop(child);
      const timer = setTimeout(() => {
        this.#options.onLog(`[supervisor] the Core didn't stop within ${this.#stopGraceMs} ms; killing it`);
        child.kill("SIGKILL");
      }, this.#stopGraceMs);
      await exited;
      clearTimeout(timer);
    }
    this.#child = undefined;
    this.#setState({ kind: "stopped" });
  }

  /**
   * The graceful stop: EOF on the Core's stdin (`serve --handshake` shuts down on it). Not
   * SIGTERM, which on Windows is TerminateProcess and skips the Core's shutdown (run file, locks,
   * the clean record in dogfood.db).
   */
  #askToStop(child: ChildProcess): void {
    child.stdin?.end();
  }

  #setState(state: CoreState): void {
    this.#state = state;
    this.#options.onState(state);
  }

  #spawn(): void {
    const { launch } = this.#options;
    const token = randomBytes(32).toString("base64url");
    const args = [...launch.entry, "serve", "--hostname", "127.0.0.1", "--port", "0", "--handshake", "--workspace", launch.workspace];
    if (launch.dataDir) args.push("--data-dir", launch.dataDir);
    this.#setState({ kind: "starting" });
    const env: NodeJS.ProcessEnv = { ...process.env, ...(typeof launch.env === "function" ? launch.env() : launch.env), MERMAIDE_CORE_TOKEN: token };
    // The extension host runs Electron as Node; the Core runs on its own Node binary.
    delete env.ELECTRON_RUN_AS_NODE;
    // stdin is the Core's stop channel: nothing is written to it, and closing it stops the Core.
    // If this process dies, the OS closes it, and the Core shuts down instead of lingering.
    const child = spawn(launch.node, args, {
      env,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    this.#child = child;
    // A Core that's already gone makes the pipe fail (EPIPE); its exit is handled below.
    child.stdin?.on("error", () => undefined);

    let stderr = "";
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string) => {
      stderr += chunk;
      const lines = stderr.split("\n");
      stderr = lines.pop() ?? "";
      for (const line of lines) if (line) this.#options.onLog(line);
    });

    let stdout = "";
    let handshaken = false;
    const timeout = setTimeout(() => {
      if (handshaken) return;
      this.#options.onLog(`[supervisor] no handshake within ${HANDSHAKE_TIMEOUT_MS / 1000}s; killing the Core`);
      child.kill("SIGKILL");
    }, HANDSHAKE_TIMEOUT_MS);
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      if (handshaken) return;
      stdout += chunk;
      const newline = stdout.indexOf("\n");
      if (newline < 0) return;
      handshaken = true;
      clearTimeout(timeout);
      this.#onHandshake(child, stdout.slice(0, newline), token);
    });

    child.on("error", (error) => this.#options.onLog(`[supervisor] couldn't start the Core: ${error.message}`));
    child.on("exit", (code, signal) => {
      clearTimeout(timeout);
      clearTimeout(this.#stableTimer);
      if (this.#child !== child) return;
      this.#core = undefined;
      this.#child = undefined;
      if (this.#stopping) return;
      if (code === EXIT_USAGE || code === EXIT_ALREADY_RUNNING) {
        const reason = code === EXIT_ALREADY_RUNNING ? ALREADY_RUNNING_REASON : "The Core refused its start options (see the logs)";
        this.#setState({ kind: "failed", reason });
        return;
      }
      this.#scheduleRestart(signal ? `killed by ${signal}` : `exited with code ${String(code)}`);
    });
  }

  async #attach(input: { workspace: string; dataDir: string }, installed: boolean, generation: number): Promise<void> {
    this.#setState({ kind: "starting" });
    try {
      if (installed) {
        const env = typeof this.#options.launch.env === "function" ? this.#options.launch.env() : this.#options.launch.env;
        await ensureInstalledDaemon(input, { ...process.env, ...env });
      }
      const attached = await connectCore({ ...input, startIfMissing: false });
      if (this.#stopping || generation !== this.#generation) { await attached.close(); return; }
      if (attached.run.owner !== "daemon") { await attached.close(); throw new Error("The installed daemon does not own this workspace."); }
      this.#attached = attached;
      const core: RunningCore = { daemon: true, handshake: attached.run, baseUrl: "http://127.0.0.1:" + attached.run.port, token: attached.token, client: attached.client };
      this.#core = core;
      this.#stableTimer = setTimeout(() => (this.#attempt = 0), this.#stableAfterMs);
      this.#setState({ kind: "healthy", version: attached.run.version, protocol: attached.run.protocol, pid: attached.run.pid });
      this.#options.onReady(core);
      const watch = async () => {
        if (this.#attached !== attached || this.#stopping) return;
        const response = await attached.client.call("coreStatus", {});
        if (this.#attached !== attached || this.#stopping) return;
        if (!response.ok || response.value.pid !== attached.run.pid || response.value.startedAt !== attached.run.startedAt) {
          this.#attached = undefined; this.#core = undefined; await attached.close();
          this.#scheduleRestart("daemon connection ended"); return;
        }
        this.#attachmentTimer = setTimeout(() => { void watch(); }, 1000);
      };
      this.#attachmentTimer = setTimeout(() => { void watch(); }, 1000);
    } catch (error) {
      const reason = error instanceof DaemonSettingsError ? error.message : "The workspace daemon is stopped, unavailable or incompatible. Inspect mermaide daemon status.";
      this.#options.onLog("[supervisor] " + reason);
      if (!this.#stopping && generation === this.#generation) this.#setState({ kind: "failed", reason });
    }
  }

  #onHandshake(child: ChildProcess, line: string, token: string): void {
    let handshake: Handshake;
    try {
      handshake = Handshake.parse(JSON.parse(line));
    } catch {
      this.#options.onLog(`[supervisor] bad handshake line: ${line.slice(0, 200)}`);
      child.kill("SIGKILL");
      return;
    }
    if (handshake.protocol !== PROTOCOL_VERSION) {
      this.#stopping = true;
      this.#askToStop(child);
      const timer = setTimeout(() => child.kill("SIGKILL"), this.#stopGraceMs);
      child.once("exit", () => clearTimeout(timer));
      this.#setState({ kind: "failed", reason: `The Core speaks protocol ${handshake.protocol}; this extension needs ${PROTOCOL_VERSION}` });
      return;
    }
    const baseUrl = `http://127.0.0.1:${handshake.port}`;
    const core: RunningCore = { handshake, baseUrl, token, client: createClient({ baseUrl, token }) };
    this.#core = core;
    this.#stableTimer = setTimeout(() => (this.#attempt = 0), this.#stableAfterMs);
    this.#setState({ kind: "healthy", version: handshake.version, protocol: handshake.protocol, pid: handshake.pid });
    this.#options.onReady(core);
  }

  #scheduleRestart(reason: string): void {
    this.#attempt += 1;
    const inMs = this.#restartDelay(this.#attempt);
    this.#options.onLog(`[supervisor] Core ${reason}; restarting in ${inMs} ms (attempt ${this.#attempt})`);
    this.#setState({ kind: "restarting", attempt: this.#attempt, inMs, reason });
    this.#restartTimer = setTimeout(() => {
      if (!this.#stopping) this.start();
    }, inMs);
  }
}
