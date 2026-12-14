// The sandbox service (R10.4, R10.10; design: "Sandbox"). Agent shell commands (3.9), hook
// commands (4.5), background processes, stdio MCP servers that opt in (4.7), and External Agent
// terminals (6.3) all start through `Sandbox.wrap`: it takes what `SecretReferences.prepare`
// produced (values already substituted, used at once and never stored) and a profile, and
// returns what to hand to `spawn` or node-pty. Where there's no sandbox, `wrap` passes the
// command through with `sandboxed: false`; hard floors and approvals still apply, and the IDE
// shows "Sandbox: off" from `status()`.
//
// The launcher's environment drops LD_PRELOAD, LD_AUDIT, and DYLD_* (they would load code into
// sandbox-exec, sh, or bwrap before the sandbox exists), and NO_PROXY (every request goes to
// the proxy). Nothing here logs an environment.
//
// On Linux, a protected path that doesn't exist yet (`.mermaide/lock.json` before 4.2 writes
// one) is blocked by mounting an empty read-only file or folder there, and a mount needs a
// target: bwrap creates it on the host, inside the writable root, when the process starts, and
// `release()` removes it. A bind-mounted writable root is the host's folder, so the host sees
// that target come and go; only a copy-on-write overlay of the folder could hide it, and that
// would also hide the command's real edits there. So the Core keeps a journal of these targets
// (`Sandbox.isHostArtifact`), and its file watchers skip them: they're never reported as edits.
// SPDX-License-Identifier: Apache-2.0
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, rmdirSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { startEgressProxy, type Egress, type EgressProxy, type ProxyLookup } from "@mermaide/egress";
import { canonicalPath, type PreparedSpawn } from "@mermaide/policy";
import { bwrapArgs, SANDBOX_LANDLOCK_HELPER, SANDBOX_PROXY_SOCKET, type SyntheticTarget } from "./bwrap.ts";
import { detectCapability, type Capability, type DetectOptions, type SandboxMechanism, type SandboxOffReason } from "./capability.ts";
import { landlockArgs, type LandlockOffReason } from "./landlock.ts";
import type { SandboxProfile } from "./profile.ts";
import { seatbeltArgs } from "./seatbelt.ts";
import { seccompBytes } from "./seccomp.ts";

/** What `GET /mermaide/v1/sandbox` reports. */
export interface SandboxStatus {
  readonly available: boolean;
  readonly mechanism: SandboxMechanism | null;
  readonly reason: SandboxOffReason | null;
  readonly detail: string | null;
  /** The layers in use, for the tooltip: `seatbelt`, or `bubblewrap`, `landlock`, `seccomp`; then `egress-proxy`. */
  readonly layers: readonly string[];
  /** On Linux with bubblewrap: whether Landlock is on (and its ABI), or why it's off. Null elsewhere. */
  readonly landlock: LandlockStatus | null;
}

export type LandlockStatus = { readonly state: "on"; readonly abi: number } | { readonly state: "off"; readonly reason: LandlockOffReason; readonly detail: string | null };

/** The status as one line for logs and support: `bubblewrap: on, landlock: off (helper_missing: …), seccomp: on`. */
export function describeLayers(status: SandboxStatus): string {
  if (!status.available) return `sandbox: off (${status.reason ?? "unknown"}${status.detail ? `: ${status.detail}` : ""})`;
  const parts = status.layers.map((layer) => (layer === "landlock" && status.landlock?.state === "on" ? `landlock: on (ABI ${status.landlock.abi})` : `${layer}: on`));
  if (status.landlock?.state === "off") parts.splice(1, 0, `landlock: off (${status.landlock.reason}${status.landlock.detail ? `: ${status.landlock.detail}` : ""})`);
  return parts.join(", ");
}

/** A process to start: an executable, its arguments, environment, and folder. */
export interface SpawnTarget {
  readonly file: string;
  readonly args: readonly string[];
  readonly env: Readonly<Record<string, string>>;
  readonly cwd: string;
}

/** A prepared spawn as a target: a command line runs under `shell -c`, arguments run as they are. */
export function spawnTarget(prepared: PreparedSpawn, options: { readonly cwd: string; readonly shell?: string }): SpawnTarget {
  if (prepared.command !== undefined) return { file: options.shell ?? "/bin/sh", args: ["-c", prepared.command], env: prepared.env, cwd: options.cwd };
  const [file, ...args] = prepared.args ?? [];
  if (file === undefined) throw new Error("A prepared spawn needs a command line or arguments.");
  return { file, args, env: prepared.env, cwd: options.cwd };
}

export interface WrappedSpawn {
  readonly command: string;
  readonly args: readonly string[];
  readonly env: Readonly<Record<string, string>>;
  readonly cwd: string;
  readonly sandboxed: boolean;
  /** Call once the process has exited: stops its proxy and removes its temporary files. */
  release(): Promise<void>;
}

export interface WrapOptions {
  /** Names the process in the egress audit log: `sandbox:<label>`. */
  readonly label: string;
  readonly sessionId?: string;
  /** An invocation-bound permit; aborting it closes that proxy connection. */
  readonly networkPermit?: import("@mermaide/egress").EgressProxyOptions["permit"];
}

export interface SandboxOptions {
  /** Needed for profiles with network access: the proxy checks local-only mode and writes the audit log through it. */
  readonly egress?: Pick<Egress, "allows" | "audit">;
  /** Node for the in-namespace bridge on Linux (default: this process's). */
  readonly nodePath?: string;
  /** Test hook: how the proxy resolves names. */
  readonly lookup?: ProxyLookup;
  /** Where per-process files go on Linux (default: the OS temp folder). */
  readonly tmpRoot?: string;
}

const LAUNCHER_ENV_DENY = /^(LD_PRELOAD|LD_AUDIT|DYLD_.*|NO_PROXY|no_proxy)$/;
/** The bridge's port inside a Linux sandbox's own network namespace. */
export const BRIDGE_PORT = 3128;

/**
 * Inside the Linux sandbox's empty network namespace: listen on 127.0.0.1:<port>, forward each
 * connection to the proxy's unix socket, and run the command once listening. Signals are
 * passed on, and the bridge exits with the command's status.
 */
export const BRIDGE_SCRIPT = [
  'const net=require("node:net"),{spawn}=require("node:child_process"),os=require("node:os");',
  "const [socket,port,file,...args]=process.argv.slice(1);",
  "const server=net.createServer((c)=>{const u=net.connect(socket);c.on('error',()=>u.destroy());u.on('error',()=>c.destroy());c.pipe(u);u.pipe(c);});",
  "server.listen(Number(port),'127.0.0.1',()=>{",
  "const child=spawn(file,args,{stdio:'inherit'});",
  "for(const s of ['SIGINT','SIGTERM','SIGHUP','SIGQUIT'])process.on(s,()=>child.kill(s));",
  "child.on('error',(e)=>{process.stderr.write(file+': '+e.message+'\\n');process.exit(127);});",
  "child.on('exit',(code,signal)=>process.exit(signal?128+(os.constants.signals[signal]||1):code??1));",
  "});",
].join("");

const proxyEnv = (url: string): Record<string, string> => Object.fromEntries(["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY"].flatMap((name) => [[name, url], [name.toLowerCase(), url]]));

/** How long a released mount target still counts as the sandbox's: its delete event arrives a little after the removal. */
export const HOST_ARTIFACT_GRACE_MS = 5_000;

interface ArtifactEntry {
  readonly kind: SyntheticTarget["kind"];
  /** Running processes that use it. */
  holders: number;
  /** When the last holder released it (0 while held). */
  releasedAt: number;
}

/**
 * The mount targets bwrap creates on the host for missing protected paths (bwrap.ts: an empty
 * read-only file, or an empty folder, in a writable root). The host sees them appear when a
 * sandboxed process starts and disappear after it ends; they're the sandbox's, not edits. The
 * file watcher asks `isArtifact` so a shell call's change window, config recompiles, and other
 * listeners don't take them for the agent's (or anyone's) changes. A path counts only while it
 * still looks like the target: gone, or an empty file (or empty folder). One that got content
 * is a real change and is reported.
 */
class HostArtifacts {
  readonly #entries = new Map<string, ArtifactEntry>();

  acquire(target: SyntheticTarget): void {
    const entry = this.#entries.get(target.path);
    if (entry) {
      entry.holders += 1;
      entry.releasedAt = 0;
    } else {
      this.#entries.set(target.path, { kind: target.kind, holders: 1, releasedAt: 0 });
    }
  }

  /** Returns true when no running process uses the target anymore. */
  release(target: SyntheticTarget, now: number): boolean {
    const entry = this.#entries.get(target.path);
    if (!entry) return true;
    entry.holders = Math.max(0, entry.holders - 1);
    if (entry.holders > 0) return false;
    entry.releasedAt = now;
    return true;
  }

  /** Stop counting a released target as the sandbox's (something real is at its path now). */
  forget(file: string): void {
    const entry = this.#entries.get(file);
    if (entry && entry.holders === 0) this.#entries.delete(file);
  }

  isArtifact(file: string, now: number): boolean {
    if (this.#entries.size === 0) return false;
    this.#prune(now);
    for (const candidate of new Set([path.resolve(file), realParent(file)])) {
      const entry = this.#entries.get(candidate);
      if (!entry) continue;
      if (looksLikeTarget(candidate, entry.kind)) return true;
      // A released target that got real content is a real file now, and so is what happens to it next.
      this.forget(candidate);
      return false;
    }
    return false;
  }

  #prune(now: number): void {
    for (const [file, entry] of this.#entries) if (entry.holders === 0 && now - entry.releasedAt > HOST_ARTIFACT_GRACE_MS) this.#entries.delete(file);
  }
}

/** The path with its folder's symlinks resolved (a watcher's root may be spelled differently from the profile's). */
function realParent(file: string): string {
  const resolved = path.resolve(file);
  return path.join(canonicalPath(path.dirname(resolved)), path.basename(resolved));
}

function lexists(file: string): boolean {
  try {
    lstatSync(file);
    return true;
  } catch {
    return false;
  }
}

function looksLikeTarget(file: string, kind: SyntheticTarget["kind"]): boolean {
  let stats;
  try {
    stats = lstatSync(file);
  } catch {
    return true;
  }
  if (kind === "file") return stats.isFile() && stats.size === 0;
  if (!stats.isDirectory()) return false;
  try {
    return readdirSync(file).length === 0;
  } catch {
    // A folder that can't be listed can't be shown to be empty: count it as a change.
    return false;
  }
}

export class Sandbox {
  readonly capability: Capability;
  readonly #options: SandboxOptions;
  /** Synthetic mount targets in use by running processes (shared, so one process's cleanup doesn't remove another's), and recently released ones. */
  static readonly #artifacts = new HostArtifacts();

  /**
   * Whether a change at `file` on the host is the sandbox's own doing: a mount target bwrap
   * created for a missing protected path, still empty or already removed. File watchers skip
   * these so they aren't reported as edits.
   */
  static isHostArtifact(file: string): boolean {
    return Sandbox.#artifacts.isArtifact(file, Date.now());
  }

  /** `Sandbox.isHostArtifact`, for code that holds a sandbox. */
  isHostArtifact(file: string): boolean {
    return Sandbox.isHostArtifact(file);
  }

  constructor(capability: Capability, options: SandboxOptions = {}) {
    this.capability = capability;
    this.#options = options;
  }

  static async detect(options: SandboxOptions & { readonly detect?: DetectOptions } = {}): Promise<Sandbox> {
    return new Sandbox(await detectCapability(options.detect), options);
  }

  status(): SandboxStatus {
    const capability = this.capability;
    if (!capability.available) return { available: false, mechanism: null, reason: capability.reason, detail: capability.detail, layers: [], landlock: null };
    const egress = this.#options.egress ? ["egress-proxy"] : [];
    if (capability.mechanism === "seatbelt") return { available: true, mechanism: "seatbelt", reason: null, detail: null, layers: ["seatbelt", ...egress], landlock: null };
    const landlock = capability.landlock;
    const on = landlock.state === "on";
    return {
      available: true,
      mechanism: "bubblewrap",
      reason: null,
      detail: null,
      layers: ["bubblewrap", ...(on ? ["landlock"] : []), "seccomp", ...egress],
      landlock: on ? { state: "on", abi: landlock.abi } : { state: "off", reason: landlock.reason, detail: landlock.detail },
    };
  }

  async wrap(target: SpawnTarget, profile: SandboxProfile, options: WrapOptions): Promise<WrappedSpawn> {
    const capability = this.capability;
    if (profile.restricted && (!capability.available || capability.mechanism !== "seatbelt")) throw new Error("Restricted plugin profiles require the verified macOS sandbox.");
    if (options.networkPermit && !capability.available) throw new Error("Invocation network permits require the OS sandbox.");
    if (profile.browserIPC && (!capability.available || capability.mechanism !== "seatbelt")) throw new Error("Research browser IPC requires the verified macOS sandbox.");
    if (profile.gitHookSocket !== undefined && (!path.isAbsolute(profile.gitHookSocket) || /[\x00-\x1f\x7f]/.test(profile.gitHookSocket) || !capability.available || capability.mechanism !== "seatbelt")) throw new Error("Git hook private attachment requires an exact socket and a verified macOS sandbox.");
    if (profile.localIPC && (!capability.available || capability.mechanism !== "seatbelt")) throw new Error("Local agent servers require a verified macOS sandbox; this platform is not supported yet.");
    if (!capability.available) return { command: target.file, args: target.args, env: target.env, cwd: target.cwd, sandboxed: false, release: () => Promise.resolve() };
    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries(target.env)) if (!LAUNCHER_ENV_DENY.test(key)) env[key] = value;
    const argv = [target.file, ...target.args];
    const cleanups: (() => Promise<void> | void)[] = [];
    const release = async () => {
      for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
    };
    try {
      const startProxy = async (listen: { readonly path: string } | { readonly port: number }): Promise<EgressProxy> => {
        if (profile.network.kind !== "proxy") throw new Error("no network");
        const egress = this.#options.egress;
        if (!egress) throw new Error("A sandbox profile with network access needs the Core's Egress.");
        const proxy = await startEgressProxy({ egress, allow: profile.network.allow, purpose: `sandbox:${options.label}`, listen, ...(options.networkPermit ? { permit: options.networkPermit } : {}), ...(options.sessionId ? { sessionId: options.sessionId } : {}), ...(this.#options.lookup ? { lookup: this.#options.lookup } : {}) });
        cleanups.push(() => proxy.close());
        return proxy;
      };
      if (capability.mechanism === "seatbelt") {
        const proxy = profile.network.kind === "proxy" ? await startProxy({ port: 0 }) : undefined;
        if (proxy?.port) Object.assign(env, proxyEnv(`http://127.0.0.1:${proxy.port}`));
        return { command: capability.executable, args: seatbeltArgs({ profile, proxyPort: proxy?.port ?? null, argv }), env, cwd: target.cwd, sandboxed: true, release };
      }
      const dir = mkdtempSync(path.join(this.#options.tmpRoot ?? os.tmpdir(), "mermaide-sandbox-"));
      chmodSync(dir, 0o700);
      cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
      const privateTmp = path.join(dir, "tmp");
      mkdirSync(privateTmp, { mode: 0o700 });
      const emptyFile = path.join(dir, "empty");
      writeFileSync(emptyFile, "", { mode: 0o444 });
      const deniedFile = path.join(dir, "denied");
      writeFileSync(deniedFile, "", { mode: 0o000 });
      const filter = path.join(dir, "seccomp.bpf");
      writeFileSync(filter, seccompBytes(capability.arch), { mode: 0o400 });
      let proxySocket: string | null = null;
      let command = argv;
      if (profile.network.kind === "proxy") {
        proxySocket = (await startProxy({ path: path.join(dir, "proxy.sock") })).path;
        command = [this.#options.nodePath ?? process.execPath, "-e", BRIDGE_SCRIPT, SANDBOX_PROXY_SOCKET, String(BRIDGE_PORT), ...argv];
        Object.assign(env, proxyEnv(`http://127.0.0.1:${BRIDGE_PORT}`));
      }
      // Landlock (landlock.ts): bubblewrap starts this process's own copy of the helper, which
      // restricts itself and then execs the command (the proxy bridge too, when there is one).
      let landlockHelper: string | null = null;
      if (capability.landlock.state === "on") {
        landlockHelper = path.join(dir, "landlock-helper");
        writeFileSync(landlockHelper, capability.landlock.bytes, { mode: 0o500 });
        command = [SANDBOX_LANDLOCK_HELPER, ...landlockArgs(profile), "--", ...command];
      }
      const runtimeDir = env.XDG_RUNTIME_DIR ?? (typeof process.getuid === "function" ? `/run/user/${process.getuid()}` : null);
      const built = bwrapArgs({ profile, argv: command, cwd: target.cwd, privateTmp, emptyFile, deniedFile, proxySocket, runtimeDir, landlockHelper });
      for (const synthetic of built.synthetic) {
        Sandbox.#artifacts.acquire(synthetic);
        cleanups.push(() => Sandbox.#releaseSynthetic(synthetic));
      }
      return {
        command: "/bin/sh",
        // bwrap reads the filter from fd 3; the shell opens it, so this works under node-pty too.
        args: ["-c", 'exec 3<"$1"; shift; exec "$@"', "mermaide-sandbox", filter, capability.executable, ...built.args],
        env,
        cwd: target.cwd,
        sandboxed: true,
        release,
      };
    } catch (error) {
      await release();
      throw error;
    }
  }

  /** Remove a mount target bwrap left on the host, once no running process uses it and it's still empty. */
  static #releaseSynthetic(target: SyntheticTarget): void {
    // The entry stays for a grace period, so the removal's delete event is still known as ours.
    if (!Sandbox.#artifacts.release(target, Date.now())) return;
    try {
      if (target.kind === "directory" && readdirSync(target.path).length === 0) return void rmdirSync(target.path);
      if (target.kind === "file" && statSync(target.path).size === 0) return void unlinkSync(target.path);
    } catch {
      // Already gone, or the Core wrote something there meanwhile: leave it.
    }
    // Left in place because something real is there now: from here on, it's not the sandbox's.
    if (lexists(target.path)) Sandbox.#artifacts.forget(target.path);
  }
}
