// The `shell` tool (R36.4, R36.5, R10.4, R10.9): one command line in the user's shell, in a PTY
// (node-pty), inside the OS sandbox. For each call, in this order:
//
// 1. The environment is filtered (Codex's rules: names containing KEY, SECRET, or TOKEN, and
//    LD_*, DYLD_*, NODE_OPTIONS are dropped), then `$env:NAME` references are resolved by
//    `SecretReferences.prepare` (the keychain, then the Core's environment). The values go to the
//    child's environment only, and to the Core's redactor, so output that echoes one is redacted
//    at the pipeline's redaction step. The transcript keeps the reference.
// 2. `Sandbox.wrap` puts the command under Seatbelt or bubblewrap + seccomp with the workspace's
//    profile (`profileFromFloors`). Where there's no sandbox it runs as is, and the result says
//    "Sandbox: off". `release()` runs once the process has exited, whatever happens.
// 3. A change window and the per-call shadow Git comparison jointly report
//    `editedFiles`, even if the watcher delivers a partial batch or none at all.
// 4. The command gets its timeout (default 120 s, the model may ask for up to the cap); a
//    timed-out or aborted command's process group is killed. Exit codes follow Codex: 124 for a
//    timeout, 128+n for signal n. Output keeps its head and tail past the cap (Codex's
//    HeadTailBuffer), with escape sequences removed.
import { stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { Tool, ToolOutput } from "@mermaide/engine";
import { shellKindOf, type SecretReferences } from "@mermaide/policy";
import { spawnTarget, type Sandbox, type SandboxProfile, type WrappedSpawn } from "@mermaide/sandbox";
import { z } from "zod";
import type { Workspace } from "./paths.ts";
import { loadPty, type Pty } from "./pty.ts";
import type { ChangeWindow, FileWatcher } from "./watcher.ts";

export const SHELL_DEFAULT_TIMEOUT_SEC = 120;
export const SHELL_MAX_TIMEOUT_SEC = 600;
/** Bytes of output kept from the start and from the end. */
const HEAD_BYTES = 24 * 1024;
const TAIL_BYTES = 24 * 1024;

export interface ShellToolOptions {
  readonly workspace: Workspace;
  readonly sandbox: Pick<Sandbox, "wrap"> & Partial<Pick<Sandbox, "isHostArtifact">>;
  /** The sandbox profile, built from the policy's floor context when the call starts. */
  readonly profile: () => SandboxProfile;
  readonly secrets: Pick<SecretReferences, "prepare">;
  /** Reports workspace events, including files outside the snapshot's coverage. */
  readonly watcher?: Pick<FileWatcher, "open">;
  /** Restricts filenames in model output only. Review keeps the full list. */
  readonly canReportEdit?: (absolute: string) => boolean;
  /** The user's shell (R36.5). Default: `defaultShell` (PowerShell on Windows; $SHELL, else /bin/sh). */
  readonly shell?: string;
  /** Arguments from the user-selected terminal profile, before the command flag. */
  readonly shellArgs?: readonly string[];
  /** The environment commands start from (default: the Core's). */
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly defaultTimeoutSec?: number;
  readonly maxTimeoutSec?: number;
}

/**
 * The shell a command line runs under (`<shell> -c <line>`), for the shell tool and command hooks
 * alike, so the two can't drift. On Windows it's PowerShell, which takes `-c` as `-Command`, so
 * the same form works there (untested beyond that: Windows has no sandbox yet). POSIX-syntax lines
 * (hooks from Kiro, `&&` under Windows PowerShell 5.1) need Git Bash or WSL there, for example a
 * hook command of `bash -c '…'`. On POSIX, `posix` picks the user's $SHELL (the shell tool, R36.5)
 * or /bin/sh (hooks: POSIX shell lines, as in Kiro).
 */
export function defaultShell(input: { readonly posix: "user" | "sh"; readonly platform?: NodeJS.Platform; readonly env?: Readonly<Record<string, string | undefined>> }): string {
  if ((input.platform ?? process.platform) === "win32") return "powershell.exe";
  return input.posix === "user" ? ((input.env ?? process.env).SHELL ?? "/bin/sh") : "/bin/sh";
}

const ShellArgs = z
  .object({
    command: z.string().trim().min(1).max(64 * 1024),
    cwd: z.string().min(1).max(4096).optional(),
    timeoutSec: z.number().int().min(1).optional(),
    description: z.string().max(500).optional(),
  })
  .strict();

/** Codex's environment filter: secrets by name, and variables that inject code into the child. */
const DROPPED_ENV = /KEY|SECRET|TOKEN|PASSWORD|^LD_|^DYLD_|^NODE_OPTIONS$/i;

export function commandEnv(base: Readonly<Record<string, string | undefined>>): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(base)) if (value !== undefined && !DROPPED_ENV.test(key)) env[key] = value;
  // Plain output for the model: no pager, no colors, a terminal that doesn't ask for more.
  return { ...env, TERM: "dumb", NO_COLOR: "1", PAGER: "cat", GIT_PAGER: "cat", GIT_TERMINAL_PROMPT: "0" };
}

/** Escape sequences (CSI, OSC, and single-character escapes) and carriage returns before a newline. */
// eslint-disable-next-line no-control-regex
const ANSI = /\u001b\[[0-?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)|\u001b[@-Z\\-_]/g;
export const plainText = (text: string): string => text.replace(ANSI, "").replace(/\r+\n/g, "\n").replace(/\r/g, "\n");

/** The first and last bytes of a stream, with a count of what was dropped between (Codex's HeadTailBuffer). */
export class HeadTailBuffer {
  #head = "";
  #tail = "";
  #dropped = 0;
  readonly #headMax: number;
  readonly #tailMax: number;

  constructor(headMax = HEAD_BYTES, tailMax = TAIL_BYTES) {
    this.#headMax = headMax;
    this.#tailMax = tailMax;
  }

  push(chunk: string): void {
    if (this.#head.length < this.#headMax) {
      const room = this.#headMax - this.#head.length;
      this.#head += chunk.slice(0, room);
      chunk = chunk.slice(room);
    }
    if (chunk === "") return;
    this.#tail += chunk;
    if (this.#tail.length > this.#tailMax) {
      this.#dropped += this.#tail.length - this.#tailMax;
      this.#tail = this.#tail.slice(-this.#tailMax);
    }
  }

  toString(): string {
    return this.#dropped > 0 ? `${this.#head}\n… [${this.#dropped} characters of output left out] …\n${this.#tail}` : this.#head + this.#tail;
  }
}

const SIGNALS = os.constants.signals as Readonly<Record<string, number>>;

export function shellTool(options: ShellToolOptions): Tool {
  const { workspace } = options;
  const defaultTimeout = options.defaultTimeoutSec ?? SHELL_DEFAULT_TIMEOUT_SEC;
  const maxTimeout = Math.max(defaultTimeout, options.maxTimeoutSec ?? SHELL_MAX_TIMEOUT_SEC);
  const shell = options.shell ?? defaultShell({ posix: "user" });
  // How `$env:NAME` is written into the line for this shell (`${NAME}`, or PowerShell's own `$env:NAME`).
  const kind = shellKindOf(shell);
  return {
    name: "shell",
    description:
      `Run a command line in the user's shell (${path.basename(shell)}) in the workspace, inside the OS sandbox: it can write only the workspace and temp folders, and has no network. ` +
      `It times out after ${defaultTimeout} s unless you pass timeoutSec (at most ${maxTimeout}). To use a secret, write $env:NAME where its value goes. Output shows the exit code.`,
    inputSchema: {
      type: "object",
      properties: {
        command: { type: "string", description: "The command line." },
        cwd: { type: "string", description: "The folder to run in, relative to the workspace root (default: the root)." },
        timeoutSec: { type: "integer", minimum: 1, maximum: maxTimeout },
        description: { type: "string", description: "What the command does, in a few words, for the user." },
      },
      required: ["command"],
      additionalProperties: false,
    },
    effect: "side-effect",
    usesProcess: true,
    // The tool kills its own command at its timeout; the runtime's limit is only a backstop.
    timeoutMs: (maxTimeout + 15) * 1000,
    permissions(args) {
      const parsed = ShellArgs.safeParse(args ?? {});
      return parsed.success ? [{ kind: "shell", target: parsed.data.command, cwd: workspace.resolve(parsed.data.cwd ?? ".") }] : undefined;
    },
    async run(args, context) {
      const parsed = ShellArgs.safeParse(args ?? {});
      if (!parsed.success) return { output: `The shell tool needs {"command": "…"}: ${parsed.error.issues.map((issue) => `${issue.path.join(".") || "args"} ${issue.message}`).join("; ")}`, isError: true };
      const cwd = workspace.resolve(parsed.data.cwd ?? ".");
      if (!workspace.contains(cwd, { allowRoot: true })) return { output: "Refused: cwd must be inside the workspace.", isError: true };
      if (!(await stat(cwd).catch(() => undefined))?.isDirectory()) return { output: `No folder at ${workspace.display(cwd)}.`, isError: true };
      const timeoutSec = Math.min(parsed.data.timeoutSec ?? defaultTimeout, maxTimeout);

      const prepared = await options.secrets.prepare({ command: parsed.data.command, shell: kind }, commandEnv(options.env ?? process.env));
      if (!prepared.ok) return { output: `Not run: ${prepared.error.message}`, isError: true };
      let wrapped: WrappedSpawn;
      try {
        const target = spawnTarget(prepared.value, { cwd, shell });
        wrapped = await options.sandbox.wrap({ ...target, args: [...(options.shellArgs ?? []), ...target.args] }, options.profile(), { label: "shell", sessionId: context.sessionId });
      } catch (error) {
        return { output: `Not run: the sandbox couldn't be set up (${error instanceof Error ? error.message : String(error)}).`, isError: true };
      }
      let window: ChangeWindow | undefined;
      try {
        let changedPaths: (() => Promise<readonly string[]>) | undefined;
        try {
          changedPaths = await context.shellReview?.begin();
        } catch {
          context.shellReview?.block();
          return { output: "Not run: couldn't capture the workspace for shell review.", isError: true };
        }
        context.signal.throwIfAborted();
        window = await options.watcher?.open({ standaloneShell: !changedPaths });
        const outcome = await runInPty({ wrapped, timeoutSec, signal: context.signal });
        const observed = (await window?.finish()) ?? [];
        window = undefined;
        let editedFiles = observed;
        if (changedPaths) {
          try {
            // The sandbox's temporary mount targets aren't edits. A real file
            // replacing a target still counts, just as it does for the watcher.
            const changed = (await changedPaths()).filter((file) => !options.sandbox.isHostArtifact?.(workspace.resolve(file)));
            editedFiles = [...new Set([...observed, ...changed])].sort();
          } catch {
            context.shellReview?.block();
            return { output: "Shell edit comparison failed. Inspect the workspace before continuing.", isError: true, editedFiles: observed };
          }
        }
        const canReport = options.canReportEdit;
        const visible = canReport ? editedFiles.filter((file) => canReport(workspace.resolve(file))) : editedFiles;
        return result({ outcome, timeoutSec, sandboxed: wrapped.sandboxed, editedFiles, visible });
      } finally {
        window?.cancel();
        await wrapped.release();
      }
    },
  };
}

type PtyOutcome = { readonly kind: "exited"; readonly output: string; readonly exitCode: number; readonly signal: number } | { readonly kind: "timeout" | "aborted"; readonly output: string } | { readonly kind: "failed"; readonly message: string };

function result(input: { readonly outcome: PtyOutcome; readonly timeoutSec: number; readonly sandboxed: boolean; readonly editedFiles: readonly string[]; readonly visible: readonly string[] }): ToolOutput {
  const { outcome } = input;
  const notes: string[] = [];
  let isError = true;
  switch (outcome.kind) {
    case "failed":
      return { output: `Not run: ${outcome.message}`, isError: true };
    case "exited": {
      const code = outcome.signal > 0 ? 128 + outcome.signal : outcome.exitCode;
      const name = Object.entries(SIGNALS).find(([, number]) => number === outcome.signal)?.[0];
      notes.push(outcome.signal > 0 ? `Killed by ${name ?? `signal ${outcome.signal}`} (exit code ${code})` : `Exit code: ${code}`);
      isError = code !== 0;
      break;
    }
    case "timeout":
      notes.push(`Timed out after ${input.timeoutSec} s and was stopped (exit code 124). Pass a longer timeoutSec if it needs more time.`);
      break;
    case "aborted":
      notes.push("Stopped: the turn was aborted.");
      break;
    default: {
      const _exhaustive: never = outcome;
      return _exhaustive;
    }
  }
  if (!input.sandboxed) notes.push("Sandbox: off (the OS sandbox isn't available here, so the command ran unsandboxed).");
  if (input.visible.length > 0) notes.push(`Changed files: ${input.visible.slice(0, 20).join(", ")}${input.visible.length > 20 ? `, and ${input.visible.length - 20} more` : ""}`);
  const text = plainText(outcome.output).replace(/\n+$/, "");
  return { output: `${text === "" ? "(no output)" : text}\n\n${notes.join("\n")}`, isError, ...(input.editedFiles.length > 0 ? { editedFiles: input.editedFiles } : {}) };
}

/** Kill the command's whole process group (the PTY makes it a session leader), then the PTY. */
function killGroup(pty: Pty): void {
  try {
    process.kill(-pty.pid, "SIGKILL");
  } catch {
    // Already gone.
  }
  try {
    pty.kill("SIGKILL");
  } catch {
    // Already gone.
  }
}

function runInPty(input: { readonly wrapped: WrappedSpawn; readonly timeoutSec: number; readonly signal: AbortSignal }): Promise<PtyOutcome> {
  const { wrapped } = input;
  return new Promise((resolve) => {
    if (input.signal.aborted) return resolve({ kind: "aborted", output: "" });
    let pty: Pty;
    try {
      pty = loadPty().spawn(wrapped.command, [...wrapped.args], { name: "dumb", cols: 200, rows: 50, cwd: wrapped.cwd, env: { ...wrapped.env } });
    } catch (error) {
      return resolve({ kind: "failed", message: error instanceof Error ? error.message : String(error) });
    }
    const buffer = new HeadTailBuffer();
    let stopped: "timeout" | "aborted" | undefined;
    const stop = (why: "timeout" | "aborted") => {
      if (stopped) return;
      stopped = why;
      killGroup(pty);
    };
    const timer = setTimeout(() => stop("timeout"), input.timeoutSec * 1000);
    const onAbort = () => stop("aborted");
    input.signal.addEventListener("abort", onAbort, { once: true });
    pty.onData((data) => buffer.push(data));
    pty.onExit(({ exitCode, signal }) => {
      clearTimeout(timer);
      input.signal.removeEventListener("abort", onAbort);
      // The PTY's last output can land just after the exit event.
      setImmediate(() => resolve(stopped ? { kind: stopped, output: buffer.toString() } : { kind: "exited", output: buffer.toString(), exitCode, signal: signal ?? 0 }));
    });
  });
}
