// The command runner for `command` hooks (R5.2, R5.3; design: "Hooks: Command actions"). For each
// run, in this order:
//
// 1. The environment is the shell tool's (`commandEnv`: names with KEY, SECRET, TOKEN, or
//    PASSWORD and code-injecting variables dropped), plus the hook's event and causal chain.
//    `$env:NAME` references in the command are resolved by `SecretReferences.prepare` (the
//    keychain, then the Core's environment); the values go to the child's environment only, and
//    to the Core's redactor, so output that echoes one is redacted before it reaches the model.
// 2. `Sandbox.wrap` puts the command under Seatbelt or bubblewrap + seccomp with the workspace's
//    profile (`profileFromFloors`), and `release()` always runs once it has exited.
// 3. The event JSON goes to stdin; stdout and stderr are read separately (head and tail kept past
//    the cap). The command runs in its own process group, which is killed at the timeout or when
//    the caller aborts.
import { mkdirSync, lstatSync } from "node:fs";
import path from "node:path";
import { canonicalPath, relativeInside } from "@mermaide/policy";
import { spawn } from "node:child_process";
import { shellKindOf, type SecretReferences } from "@mermaide/policy";
import { spawnTarget, type Sandbox, type SandboxProfile, type WrappedSpawn } from "@mermaide/sandbox";
import { commandEnv, defaultShell, HeadTailBuffer, plainText } from "@mermaide/tools";

/** Bytes kept from the start and from the end of each stream. */
const STREAM_KEEP = 16 * 1024;

export type CommandOutcome =
  | { readonly kind: "exited"; readonly code: number; readonly stdout: string; readonly stderr: string; readonly sandboxed: boolean }
  | { readonly kind: "timeout"; readonly stdout: string; readonly stderr: string; readonly sandboxed: boolean }
  | { readonly kind: "aborted" }
  /** It never started: a `$env:` reference that isn't set, a sandbox that couldn't be set up, a spawn error. */
  | { readonly kind: "failed"; readonly message: string };

export interface CommandRunnerOptions {
  readonly beforeRun?: (input: CommandRun) => void;
  readonly sandbox: Pick<Sandbox, "wrap">;
  /** The sandbox profile, built from the policy's floor context when the hook starts. */
  readonly profile: () => SandboxProfile;
  readonly secrets: Pick<SecretReferences, "prepare">;
  /** The environment hooks start from (default: the Core's). */
  readonly env?: Readonly<Record<string, string | undefined>>;
  /**
   * The shell for the command line. Default: the shell tool's choice for the platform
   * (`defaultShell`): /bin/sh on POSIX, since hooks are POSIX shell lines as in Kiro, and
   * powershell.exe on Windows. A Kiro hook in POSIX syntax needs Git Bash or WSL on Windows
   * (a command of `bash -c '…'`).
   */
  readonly shell?: string;
  /** The platform the default shell is picked for (default: this one). */
  readonly platform?: NodeJS.Platform;
}

export interface CommandRun {
  /** Host-owned launch bounds for a reviewed bundle. */
  readonly pearl?: { readonly root: string; readonly dataRoot: string; readonly admitted: () => boolean };
  /** Foreign plugin shell text retains its native literal syntax. */
  readonly literalConfig?: boolean;
  readonly command: string;
  readonly cwd: string;
  /** The event JSON written to stdin. Without it, stdin is empty (the spec verifier's commands). */
  readonly input?: unknown;
  readonly timeoutSec: number;
  /** Extra environment entries (the hook's event and chain). */
  readonly env?: Readonly<Record<string, string>>;
  /** Names the process in the egress audit log. */
  readonly label: string;
  readonly sessionId?: string;
  readonly signal?: AbortSignal;
}

export class CommandRunner {
  readonly #options: CommandRunnerOptions;
  /** The shell command lines run under. */
  readonly shell: string;

  constructor(options: CommandRunnerOptions) {
    this.#options = options;
    this.shell = options.shell ?? defaultShell({ posix: "sh", ...(options.platform ? { platform: options.platform } : {}) });
  }

  async run(input: CommandRun): Promise<CommandOutcome> {
    if (input.signal?.aborted) return { kind: "aborted" };
    if (input.pearl?.admitted() === false) return { kind: "failed", message: "The Pearl source changed; hook admission was revoked." };
    const configured = input.env ?? {};
    const base = { ...Object.fromEntries(Object.entries(commandEnv(this.#options.env ?? process.env)).filter(([name]) => !Object.keys(configured).some(key => process.platform === "win32" ? key.toLowerCase() === name.toLowerCase() : key === name))), ...configured };
    const prepared = input.literalConfig ? { ok: true as const, value: { names: [], command: input.command, env: base } } : await this.#options.secrets.prepare({ command: input.command, shell: shellKindOf(this.shell) }, base);
    if (!prepared.ok) return { kind: "failed", message: prepared.error.message };
    if (input.signal?.aborted) return { kind: "aborted" };
    let wrapped: WrappedSpawn;
    try {
      let profile = this.#options.profile();
      if (input.pearl) {
        const { root, dataRoot } = input.pearl;
        if (!path.isAbsolute(root) || !path.isAbsolute(dataRoot) || canonicalPath(root) !== root || canonicalPath(dataRoot) !== dataRoot || relativeInside(root, dataRoot) !== undefined) throw new Error("Pearl data and source roots must be separate owned directories.");
        mkdirSync(dataRoot, { recursive: true, mode: 0o700 });
        if (!lstatSync(dataRoot).isDirectory() || lstatSync(dataRoot).isSymbolicLink()) throw new Error("Pearl data must be a regular directory.");
        profile = { ...profile, readOnly: [...profile.readOnly, root], writable: [...profile.writable, { path: dataRoot, kind: "cache" }] };
        if (!input.pearl.admitted()) throw new Error("The Pearl source changed; hook admission was revoked.");
      }
      wrapped = await this.#options.sandbox.wrap(spawnTarget(prepared.value, { cwd: input.cwd, shell: this.shell }), profile, { label: input.label, ...(input.sessionId ? { sessionId: input.sessionId } : {}) });
    } catch (error) {
      return { kind: "failed", message: `the sandbox couldn't be set up (${error instanceof Error ? error.message : String(error)})` };
    }
    try {
      if (input.signal?.aborted) return { kind: "aborted" };
      if (input.pearl?.admitted() === false) return { kind: "failed", message: "The Pearl source changed during preparation; hook admission was revoked." };
      try { this.#options.beforeRun?.(input); } catch { return {kind:"failed",message:"Command audit admission is unavailable. Inspect Doctor before starting more work."}; }
      return await execute(wrapped, input);
    } finally {
      await wrapped.release();
    }
  }
}

function execute(wrapped: WrappedSpawn, input: CommandRun): Promise<CommandOutcome> {
  return new Promise((resolve) => {
    const stdout = new HeadTailBuffer(STREAM_KEEP, STREAM_KEEP);
    const stderr = new HeadTailBuffer(STREAM_KEEP, STREAM_KEEP);
    let stopped: "timeout" | "aborted" | undefined;
    let settled = false;
    const child = spawn(wrapped.command, [...wrapped.args], { cwd: wrapped.cwd, env: { ...wrapped.env }, stdio: ["pipe", "pipe", "pipe"], detached: true });
    const killGroup = () => {
      try {
        if (child.pid !== undefined) process.kill(-child.pid, "SIGKILL");
      } catch {
        // Already gone.
      }
      child.kill("SIGKILL");
    };
    const stop = (why: "timeout" | "aborted") => {
      if (stopped || settled) return;
      stopped = why;
      killGroup();
    };
    const timer = setTimeout(() => stop("timeout"), input.timeoutSec * 1000);
    const onAbort = () => stop("aborted");
    input.signal?.addEventListener("abort", onAbort, { once: true });
    const finish = (outcome: CommandOutcome) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      input.signal?.removeEventListener("abort", onAbort);
      resolve(outcome);
    };
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => stdout.push(chunk));
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => stderr.push(chunk));
    child.once("error", (error) => finish({ kind: "failed", message: error.message }));
    // `close` waits for the streams to end, so the last output isn't lost.
    child.once("close", (code, signal) => {
      const out = plainText(stdout.toString());
      const err = plainText(stderr.toString());
      if (stopped === "aborted") return finish({ kind: "aborted" });
      if (stopped === "timeout") return finish({ kind: "timeout", stdout: out, stderr: err, sandboxed: wrapped.sandboxed });
      finish({ kind: "exited", code: code ?? (signal ? 128 : 1), stdout: out, stderr: err, sandboxed: wrapped.sandboxed });
    });
    // A command that doesn't read its stdin closes the pipe early: that's not an error.
    child.stdin.on("error", () => undefined);
    child.stdin.end(input.input === undefined ? "" : `${JSON.stringify(input.input)}\n`);
  });
}
