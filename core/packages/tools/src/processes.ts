import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { stat } from "node:fs/promises";
import type { Tool } from "@mermaide/engine";
import { canonicalPath, shellKindOf, type SecretReferences } from "@mermaide/policy";
import type { ProcessInfo, ProcessOutput } from "@mermaide/protocol";
import { spawnTarget, type Sandbox, type SandboxProfile, type WrappedSpawn } from "@mermaide/sandbox";
import { z } from "zod";
import type { Workspace } from "./paths.ts";
import { commandEnv, defaultShell, SHELL_DEFAULT_TIMEOUT_SEC, SHELL_MAX_TIMEOUT_SEC } from "./shell.ts";
import { loadPty, type Pty } from "./pty.ts";
import { listeningPorts } from "./process-ports.ts";

export interface ProcessManagerOptions {
  readonly workspace: Workspace; readonly sandbox: Pick<Sandbox, "wrap">; readonly profile: () => SandboxProfile; readonly secrets: Pick<SecretReferences, "prepare">;
  readonly redact: (text: string) => string; readonly shell?: string; readonly shellArgs?: readonly string[]; readonly env?: Readonly<Record<string, string | undefined>>;
  readonly defaultTimeoutSec?: number; readonly maxTimeoutSec?: number; readonly sessionActive?: (id: string) => boolean; readonly onChange?: () => void;
}
export interface StartProcess { readonly sessionId: string; readonly command: string; readonly cwd?: string | undefined; readonly timeoutSec?: number | undefined; readonly keep?: boolean | undefined }
interface Entry { info: ProcessInfo; pty: Pty; raw: string; dropped: number; release: () => Promise<void>; timer: ReturnType<typeof setTimeout>; done: Promise<void>; finish: () => void; stopping?: "stopped" | "timed_out" }
const OUTPUT_LIMIT = 65_536;
const ANSI = /\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07]*(?:\x07|\x1b\\))/g;

/** Core-lifetime PTYs. Turn completion does not end their owner session. */
export class ProcessManager {
  readonly #options: ProcessManagerOptions; readonly #entries = new Map<string, Entry>(); readonly #generations = new Map<string, number>(); readonly #ended = new Set<string>(); readonly #pendingOwners = new Map<string, number>();
  #closed = false; #pending = 0; #notification: ReturnType<typeof setTimeout> | undefined; readonly #poll: ReturnType<typeof setInterval>;
  constructor(options: ProcessManagerOptions) { this.#options = options; this.#poll = setInterval(() => { if ([...this.#entries.values()].some((entry) => entry.info.state === "running")) this.#changed(); }, 2000); this.#poll.unref(); }
  #changed(): void { if (this.#notification) return; this.#notification = setTimeout(() => { this.#notification = undefined; this.#options.onChange?.(); }, 100); this.#notification.unref(); }
  #entry(id: string, sessionId?: string): Entry { const entry = this.#entries.get(id); if (!entry || (sessionId !== undefined && entry.info.sessionId !== sessionId)) throw new Error("Process not found for this owner."); return entry; }
  #text(entry: Entry): string { return this.#options.redact(entry.raw).replace(ANSI, "").replaceAll("\r", "").slice(-90_000); }
  #view(entry: Entry): ProcessInfo { return { ...entry.info, outputTail: this.#text(entry).slice(-20_000), ports: [...entry.info.ports] }; }
  resolveCwd(cwd = "."): string { return canonicalPath(this.#options.workspace.resolve(cwd)); }
  beginSession(sessionId: string): void { if (!this.#ended.has(sessionId)) return; this.#ended.delete(sessionId); this.#generations.set(sessionId, (this.#generations.get(sessionId) ?? 0) + 1); }
  async start(input: StartProcess, signal?: AbortSignal): Promise<ProcessInfo> {
    const generation = this.#generations.get(input.sessionId) ?? 0;
    const check = () => { if (signal?.aborted) throw new Error("Process start cancelled."); if (this.#closed || this.#ended.has(input.sessionId) || generation !== (this.#generations.get(input.sessionId) ?? 0) || this.#options.sessionActive?.(input.sessionId) === false) throw new Error("The owning session ended."); };
    check(); if (!input.sessionId || input.sessionId.length > 256 || !input.command.trim() || input.command.length > 20_000) throw new Error("Invalid process command or session.");
    const running = [...this.#entries.values()].filter((entry) => entry.info.state === "running"); if (running.length + this.#pending >= 32 || running.filter((entry) => entry.info.sessionId === input.sessionId).length + (this.#pendingOwners.get(input.sessionId) ?? 0) >= 16) throw new Error("The process session limit was reached.");
    this.#pending++; this.#pendingOwners.set(input.sessionId, (this.#pendingOwners.get(input.sessionId) ?? 0) + 1);
    let wrapped: WrappedSpawn | undefined;
    try {
      const cwd = this.resolveCwd(input.cwd);
      if (cwd.length > 4096 || !this.#options.workspace.contains(cwd, { allowRoot: true }) || !(await stat(cwd).catch(() => undefined))?.isDirectory()) throw new Error("Process cwd must be a directory inside the workspace.");
      const shell = this.#options.shell ?? defaultShell({ posix: "user", env: this.#options.env ?? process.env });
      const checkCwd = () => { if (canonicalPath(cwd) !== cwd || !this.#options.workspace.contains(canonicalPath(cwd), { allowRoot: true })) throw new Error("Process cwd changed outside the workspace before launch."); };
      const prepared = await this.#options.secrets.prepare({ command: input.command, shell: shellKindOf(shell) }, commandEnv(this.#options.env ?? process.env)); check(); checkCwd();
      if (!prepared.ok) throw new Error(`Process not started: ${prepared.error.message}`);
      const target = spawnTarget(prepared.value, { cwd, shell });
      wrapped = await this.#options.sandbox.wrap({ ...target, args: [...(this.#options.shellArgs ?? []), ...target.args] }, this.#options.profile(), { label: "background process", sessionId: input.sessionId }); check(); checkCwd();
      const displayCommand = this.#options.redact(input.command).replace(ANSI, "").slice(0, 20_000);
      const pty = loadPty().spawn(wrapped.command, [...wrapped.args], { name: "dumb", cols: 200, rows: 50, cwd: wrapped.cwd, env: { ...wrapped.env } });
      const cap = Math.min(SHELL_MAX_TIMEOUT_SEC, Math.max(1, this.#options.maxTimeoutSec ?? SHELL_MAX_TIMEOUT_SEC)), defaultTimeout = Math.min(cap, Math.max(1, this.#options.defaultTimeoutSec ?? SHELL_DEFAULT_TIMEOUT_SEC));
      const timeoutSec = Math.min(cap, Math.max(1, Number.isFinite(input.timeoutSec) ? input.timeoutSec! : defaultTimeout));
      const id = `proc_${randomUUID()}`;
      let finish!: () => void; const done = new Promise<void>((resolve) => { finish = resolve; });
      const entry: Entry = { info: { id, sessionId: input.sessionId, command: displayCommand, cwd, pid: pty.pid, state: "running", startedAt: new Date().toISOString(), endedAt: null, exitCode: null, signal: null, keep: input.keep ?? false, ports: [], outputTail: "" }, pty, raw: "", dropped: 0, release: wrapped.release, timer: setTimeout(() => { void this.#terminate(entry, "timed_out").catch(() => { entry.raw = `${entry.raw}\n[Process termination could not be confirmed.]`.slice(-OUTPUT_LIMIT); this.#changed(); }); }, timeoutSec * 1000), done, finish };
      this.#entries.set(id, entry); wrapped = undefined;
      pty.onData((data) => { const raw = entry.raw + data; entry.dropped += Math.max(0, raw.length - OUTPUT_LIMIT); entry.raw = raw.slice(-OUTPUT_LIMIT); this.#changed(); });
      pty.onExit(({ exitCode, signal: exitSignal }) => { if (process.platform !== "win32") { try { process.kill(-entry.info.pid, "SIGKILL"); } catch {} } clearTimeout(entry.timer); setImmediate(() => { entry.info = { ...entry.info, state: entry.stopping ?? "exited", endedAt: new Date().toISOString(), exitCode, signal: exitSignal ?? null, ports: [] }; void entry.release().catch(() => {}).finally(() => { entry.finish(); this.#changed(); }); }); });
      // Retain recent exited records, never discard an active handle.
      if (this.#entries.size > 500) for (const [key, old] of this.#entries) { if (this.#entries.size <= 500) break; if (old.info.state !== "running") this.#entries.delete(key); }
      this.#changed(); return this.#view(entry);
    } finally { this.#pending--; const pending = (this.#pendingOwners.get(input.sessionId) ?? 1) - 1; if (pending === 0) this.#pendingOwners.delete(input.sessionId); else this.#pendingOwners.set(input.sessionId, pending); if (wrapped) await wrapped.release(); }
  }
  async list(sessionId?: string): Promise<ProcessInfo[]> {
    const entries = [...this.#entries.values()].filter((entry) => sessionId === undefined || entry.info.sessionId === sessionId);
    await Promise.all(entries.filter((entry) => entry.info.state === "running").map(async (entry) => { const ports = await listeningPorts(entry.info.pid); if (entry.info.state === "running") entry.info = { ...entry.info, ports }; }));
    return entries.map((entry) => this.#view(entry));
  }
  output(id: string, sessionId?: string): ProcessOutput { const entry = this.#entry(id, sessionId); return { process: this.#view(entry), output: this.#text(entry), truncated: entry.dropped > 0 }; }
  setKeep(id: string, keep: boolean, sessionId?: string): ProcessInfo { const entry = this.#entry(id, sessionId); entry.info = { ...entry.info, keep }; this.#changed(); return this.#view(entry); }
  async #terminate(entry: Entry, reason: "stopped" | "timed_out"): Promise<void> {
    if (entry.info.state !== "running") return;
    entry.stopping ??= reason;
    if (process.platform === "win32") await new Promise<void>((resolve) => execFile("taskkill.exe", ["/PID", String(entry.info.pid), "/T", "/F"], { timeout: 3000, windowsHide: true }, () => resolve()));
    else { try { process.kill(-entry.info.pid, "SIGKILL"); } catch {} }
    try { entry.pty.kill("SIGKILL"); } catch {}
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try { await Promise.race([entry.done, new Promise<never>((_resolve, reject) => { timeout = setTimeout(() => reject(new Error("Process termination could not be confirmed.")), 5000); })]); }
    finally { if (timeout) clearTimeout(timeout); }
  }
  async stop(id: string, sessionId?: string): Promise<ProcessInfo> { const entry = this.#entry(id, sessionId); await this.#terminate(entry, "stopped"); return this.#view(entry); }
  async endSession(sessionId: string): Promise<void> { this.#ended.add(sessionId); this.#generations.set(sessionId, (this.#generations.get(sessionId) ?? 0) + 1); await Promise.all([...this.#entries.values()].filter((entry) => entry.info.sessionId === sessionId && !entry.info.keep).map((entry) => this.#terminate(entry, "stopped"))); }
  async close(): Promise<void> { this.#closed = true; clearInterval(this.#poll); if (this.#notification) clearTimeout(this.#notification); await Promise.all([...this.#entries.values()].map((entry) => this.#terminate(entry, "stopped"))); }
}

export function processTools(manager: ProcessManager): Tool[] {
  const start = z.object({ command: z.string().min(1).max(20_000), cwd: z.string().max(4096).optional(), timeoutSec: z.number().int().min(1).max(SHELL_MAX_TIMEOUT_SEC).optional() }).strict();
  const id = z.object({ id: z.string().min(1).max(100) }).strict();
  const run = (callback: () => unknown | Promise<unknown>) => Promise.resolve().then(callback).then((value) => ({ output: JSON.stringify(value) }), (error: unknown) => ({ output: error instanceof Error ? error.message : "Process operation failed.", isError: true }));
  return [
    { name: "process_start", description: "Start a background command in the sandbox. Returns immediately; process_output reads it later. Ownership lasts until the user ends this session; user keep is controlled in the Processes view.", effect: "side-effect", timeoutMs: 30_000, usesProcess: true, inputSchema: { type: "object", properties: { command: { type: "string" }, cwd: { type: "string" }, timeoutSec: { type: "integer", minimum: 1, maximum: SHELL_MAX_TIMEOUT_SEC } }, required: ["command"], additionalProperties: false }, permissions(args) { const parsed = start.safeParse(args); return parsed.success ? [{ kind: "shell", target: parsed.data.command, cwd: manager.resolveCwd(parsed.data.cwd) }] : undefined; }, run: (args, context) => run(() => { const parsed = start.parse(args); return manager.start({ ...parsed, sessionId: context.sessionId }, context.signal); }) },
    { name: "process_list", description: "List background processes owned by this session with their OS listening ports and output tails.", effect: "read-only", timeoutMs: 15_000, inputSchema: { type: "object", properties: {}, additionalProperties: false }, run: (_args, context) => run(() => manager.list(context.sessionId)) },
    { name: "process_output", description: "Read bounded redacted output from a process owned by this session.", effect: "read-only", timeoutMs: 15_000, inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"], additionalProperties: false }, run: (args, context) => run(() => manager.output(id.parse(args).id, context.sessionId)) },
    { name: "process_stop", description: "Stop a background process owned by this session, including its process group.", effect: "side-effect", timeoutMs: 15_000, inputSchema: { type: "object", properties: { id: { type: "string" } }, required: ["id"], additionalProperties: false }, run: (args, context) => run(() => manager.stop(id.parse(args).id, context.sessionId)) },
  ];
}
