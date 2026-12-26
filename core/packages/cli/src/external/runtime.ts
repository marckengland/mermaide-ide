import { spawnOwnedAgent } from "./guardian.ts";
import { importAdditions, offlineCallback, requireOfflineCommand, stageOfflinePeer, startOfflineGuardian } from "./windows-offline.ts";
import type { ExternalAgentsPort, ExternalInventory } from "@mermaide/protocol";
import { z } from "zod";
import { readdirSync } from "node:fs";
import { spawn, type ChildProcess } from "node:child_process";
import { Readable, Writable } from "node:stream";
import { join } from "node:path";
import { AcpClient, ndJsonStream, type AcpCallback, type AcpAuthMethod } from "@mermaide/acp";
import { defaultIds, type Engine, type ModelRequest, type Tool } from "@mermaide/engine";
import { canonicalPath, SecretReferences, type Exclusion, type PolicyEngine } from "@mermaide/policy";
import { ProcessManager, Workspace, type EditWorkspace } from "@mermaide/tools";
import type { Egress } from "@mermaide/egress";
import type { Sandbox, SandboxProfile } from "@mermaide/sandbox";
import type { ToolCallRecord, TurnStore } from "@mermaide/storage";
import type { Snapshot } from "@mermaide/snapshot";
import { ExternalRegistry, fingerprint } from "./registry.ts";
import { ExternalInstaller, type InstallRun } from "./install.ts";
import { ExternalModel } from "./model.ts";
import { externalCallbacks } from "./callbacks.ts";
import type { ExternalUsageReport } from "./usage.ts";
interface Options {
  workspace: string; directory: string; dataDir: string; network: Egress; sandbox: Sandbox; exclusion: Exclusion; policy: PolicyEngine;
  profile(hosts?: readonly string[]): SandboxProfile;
  engine(): Engine | undefined; journal: TurnStore; snapshot?: Snapshot; tools: readonly Tool[]; edits?: Pick<EditWorkspace, "rememberRead">; todo?: Tool; redact(text: string): string;
  usage?(request: ModelRequest, report: ExternalUsageReport): void | Promise<void>;
}
/** Deliberate allowlist: no Core token, provider key, secret references or launcher injection is inherited. */
export function externalEnvironment(base: NodeJS.ProcessEnv): Record<string, string> {
  const env: Record<string, string> = {};
  for (const name of ["PATH", "HOME", "USER", "LOGNAME", "LANG", "LC_ALL", "TMPDIR", "TEMP", "TMP", "SystemRoot", "WINDIR"]) if (base[name]) env[name] = base[name]!;
  return { ...env, NO_COLOR: "1", GIT_TERMINAL_PROMPT: "0" };
}
function boundedInput(input: ReadableStream<Uint8Array>): ReadableStream<Uint8Array> {
  let line = 0;
  return input.pipeThrough(new TransformStream({ transform(chunk: Uint8Array, controller) { for (const byte of chunk) { line = byte === 10 ? 0 : line + 1; if (line > 4_194_304) throw new Error("ACP message exceeds transport bounds."); } controller.enqueue(chunk); } }));
}
async function stop(child: ChildProcess, closed?: Promise<void>): Promise<void> {
  if (!child.pid) return;
  const exited = child.exitCode !== null || child.signalCode !== null;
  if (exited && !closed) return;
  const done = closed ?? new Promise<void>(resolve => child.once("close", () => resolve()));
  if (!exited) try { process.kill(process.platform === "win32" ? child.pid : -child.pid, "SIGKILL"); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; }
  await Promise.race([done, new Promise<never>((_resolve, reject) => { const timeout = setTimeout(() => reject(new Error("External process termination could not be confirmed.")), 5000); timeout.unref(); })]);
}
export class ExternalRuntime {
  readonly registry: ExternalRegistry;
  readonly installer: ExternalInstaller;
  readonly model: ExternalModel;
  readonly port: ExternalAgentsPort;
  readonly #options: Options;
  readonly #callbacks = new Map<string, ReturnType<typeof externalCallbacks>>();
  readonly #cleanups = new Set<Promise<void>>();
  constructor(options: Options) {
    this.#options = options;
    this.registry = new ExternalRegistry({ directory: join(options.directory, "registry"), network: options.network, cwd: options.workspace });
    this.installer = new ExternalInstaller({ directory: join(options.directory, "installs"), network: options.network, run: request => this.#installRun(request) });
    this.port = {
      inventory: () => this.inventory(),
      settings: async value => { if (value.agent) { if (value.agent.localServers && (process.platform !== "darwin" || !options.sandbox.status().available)) throw new Error("Local agent servers require a verified macOS sandbox."); await this.model.stopAll(); await this.registry.setHosts(value.agent.id, value.agent.hosts); if (value.agent.localServers !== undefined) await this.registry.setLocalServers(value.agent.id, value.agent.localServers); } await this.registry.setPublic(value.public); return this.inventory(); },
      add: async value => { await this.registry.add(value); return this.inventory(); },
      install: async (id, value) => { const entry = await this.registry.resolve(id, value.fingerprint); await this.installer.install(entry); return this.inventory(); },
    };
    this.model = new ExternalModel({
      before: async (request, signal, continuing) => {
        await Promise.all(this.#cleanups); signal.throwIfAborted();
        const executions = options.journal.toolCallsForTurn(request.turnId).filter(call => call.name === "acp_execution");
        if (!continuing && (executions.length || request.step !== 1)) {
          await this.#waitExecutionsClosed(executions);
          await this.#capture(request, true);
          options.engine()?.turns.interruptExternalTurn(request.turnId, "External execution was interrupted by a Core restart; its effects will not be replayed.");
          throw new Error("External execution was interrupted. Review Changes and start a new turn.");
        }
        if (continuing && executions.some(call => call.status === "running")) throw new Error("An external execution lease has not closed.");
        const turn = options.journal.getTurn(request.turnId);
        if (!turn || !["build", "spec-task-exec"].includes(turn.agent)) throw new Error("External agent turns require build or spec-task-exec.");
        await this.#notice(request, signal);
        const result = await options.engine()?.changes?.beforeEdit({ sessionId: request.sessionId, turnId: request.turnId });
        if (!result?.ok) throw new Error(result?.error.message ?? "External agents require working checkpoints.");
        signal.throwIfAborted();
        const id = defaultIds(Date.now).toolCall(), at = new Date().toISOString();
        options.journal.insertToolCalls([{ id, turnId: request.turnId, step: 0, position: executions.length, providerCallId: id, name: "acp_execution", args: { model: request.model, ownerPid: process.pid }, effect: "side-effect", idempotencyKey: id, status: "running", output: "External execution prepared.", isError: false, editedFiles: [], createdAt: at, startedAt: at, endedAt: null }]);
      },
      interrupt: request => {
        const state = options.journal.getTurn(request.turnId)?.state;
        if (state && ["queued", "preparing", "calling_model", "running_tools", "awaiting_user"].includes(state)) options.engine()?.turns.interruptExternalTurn(request.turnId, "External execution stopped; pending actions were cancelled.");
      },
      after: request => this.#capture(request), journal: turnId => options.journal.toolCallsForTurn(turnId),
      usage: (request, report) => options.usage?.(request, report),
      prepare: (method, params, request) => {
        if (method === "session/plan") {
          const plan = z.object({ entries: z.array(z.object({ content: z.string(), status: z.enum(["pending", "in_progress", "completed"]) })) }).parse(params);
          if (!options.todo) throw new Error("The Core todo store is unavailable.");
          return { tool: options.todo, args: { todos: plan.entries.slice(0, 50).map((entry, index) => ({ id: String(index + 1), content: entry.content.slice(0, 2000), status: entry.status })) }, response: () => ({}) };
        }
        const callback = this.#callbacks.get(request.turnId); if (!callback) throw new Error("External turn is no longer active."); return callback(method, params, request); },
      launch: input => this.#launch(input),
    });
  }
  async inventory(): Promise<ExternalInventory> {
    const list = await this.registry.list();
    const agents = await Promise.all(list.agents.map(async entry => {
      if ("command" in entry) return { ...entry, localServers: entry.localServers === true, installed: true };
      try { const installed = await this.installer.get(entry.id); return { ...entry, localServers: entry.localServers === true, installed: !!installed, ...(installed ? { checksumVerified: installed.checksumVerified } : {}) }; }
      catch { return { ...entry, localServers: entry.localServers === true, installed: false, problem: "Installed files changed or their receipt is invalid. Review the installation before using it." }; }
    }));
    return { ...list, agents };
  }
  async select(model: string): Promise<void> { await this.#command(model); }
  async #command(model: string) {
    if (!/^external\/[a-z][a-z0-9-]{0,63}$/.test(model)) throw new Error("Invalid external agent selection.");
    const id = model.slice(9), installed = await this.installer.get(id);
    if (installed && process.platform === "win32") throw new Error("Windows ACP supports only explicit offline commands.");
    if (installed) { const entry = await this.registry.resolve(id, installed.fingerprint); return { command: installed.command, args: installed.args, hosts: await this.registry.approvedHosts(id) ?? installed.hosts, fingerprint: installed.fingerprint, name: entry.name, localServers: entry.localServers === true }; }
    const entry = (await this.registry.list()).agents.find(agent => agent.id === id);
    if (!entry || !("command" in entry)) throw new Error("Install this agent or add its explicit command before starting it.");
    if (process.platform === "win32") requireOfflineCommand({ ...entry, localServers: entry.localServers === true }, process.execPath);
    return { command: entry.command, args: entry.args, hosts: entry.hosts, fingerprint: entry.fingerprint, name: entry.name, localServers: entry.localServers === true };
  }
  async #choice(request: ModelRequest, signal: AbortSignal, purpose: string, question: string, choices: readonly { id: string; label: string }[]): Promise<string | undefined> {
    const turns = this.#options.engine()?.turns; if (!turns) throw new Error("Core attention is unavailable.");
    signal.throwIfAborted();
    const raised = turns.raiseAttention({ kind: "question", sessionId: request.sessionId, turnId: request.turnId, source: `${request.turnId}:external:${purpose}:${Date.now()}`, summary: question, options: choices, detail: { toolCallId: null, question } });
    if (!raised.ok) throw new Error("External agent choice could not be shown.");
    try { const card = await turns.whenResolved(raised.value.id, signal); signal.throwIfAborted(); return card?.status === "answered" ? card.answer?.optionId ?? undefined : undefined; }
    finally { turns.cancelAttention(raised.value.id); }
  }
  async #notice(request: ModelRequest, signal: AbortSignal): Promise<void> {
    const selected = await this.#command(request.model ?? ""), id = request.model!.slice(9);
    const identity = await this.registry.noticeIdentity(id, selected.fingerprint);
    if (await this.registry.noticeAccepted(id, selected.fingerprint)) return;
    const choice = await this.#choice(request, signal, "terms", "The vendor's terms decide whether your subscription covers this third-party client. The agent owns authentication and billing. Mermaide does not receive its credentials. Continue?", [{ id: "continue", label: "Continue" }, { id: "cancel", label: "Cancel" }]);
    if (choice !== "continue") throw new Error("External agent notice was not acknowledged.");
    await this.registry.acceptNotice(id, selected.fingerprint, identity);
  }
  async #authenticate(request: ModelRequest, signal: AbortSignal, methods: readonly AcpAuthMethod[]): Promise<string | undefined> {
    const selected = await this.#choice(request, signal, "auth", "Choose the agent's own authentication flow. Never enter credentials in Mermaide.", [...methods.slice(0, 7).map((method, index) => ({ id: `method-${index}`, label: this.#options.redact(method.name).slice(0, 200) || `Login method ${index + 1}` })), { id: "cancel", label: "Cancel" }]);
    const index = selected?.match(/^method-(\d)$/)?.[1]; return index === undefined ? undefined : methods[Number(index)]?.id;
  }
  #admission(id: string): string {
    const current = this.#options.exclusion.admissionIdentity(); if (!current.complete) throw new Error("External agent exclusion admission is incomplete.");
    return fingerprint({ external: this.registry.admissionIdentity(id), policy: this.#options.policy.policy, exclusion: current.identity, excluded: [...this.#options.exclusion.excludedPaths()].sort() });
  }
  #profile(hosts: readonly string[] = [], localServers = false): SandboxProfile {
    const profile = this.#options.profile(hosts);
    return { ...profile, localIPC: localServers, readOnly: [...profile.readOnly, this.#options.directory, this.#options.dataDir], denyRead: { ...profile.denyRead, paths: [...profile.denyRead.paths, join(this.#options.directory, "registry"), join(this.#options.directory, "installs", ".install-locks"), ...[...new Set([...readdirSync(this.#options.dataDir).filter(name => join(this.#options.dataDir, name) !== this.#options.directory), "run", "workspaces", "snapshot", "tool-output", "specs", "project", "config-safety", "companion", "audit", "telemetry.db", "telemetry.db-wal", "telemetry.db-shm"])].map(name => canonicalPath(join(this.#options.dataDir, name)))] } };
  }
  async #installRun(request: InstallRun): Promise<void> {
    const profile = this.#profile(request.hosts), writable = [{ kind: "cache" as const, path: canonicalPath(request.cwd) }];
    const env = { ...externalEnvironment(process.env), ...request.env, npm_config_userconfig: "/dev/null", npm_config_globalconfig: "/dev/null" };
    const wrapped = await this.#options.sandbox.wrap({ file: request.command, args: request.args, cwd: request.cwd, env }, { ...profile, writable, readOnly: [], denyRead: { ...profile.denyRead, paths: [...profile.denyRead.paths, canonicalPath(this.#options.workspace)] } }, { label: "external-install" });
    if (!wrapped.sandboxed) { await wrapped.release(); throw new Error("External installs require an available OS sandbox."); }
    const child = spawn(wrapped.command, [...wrapped.args], { cwd: wrapped.cwd, env: { ...wrapped.env }, stdio: "ignore", detached: process.platform !== "win32" });
    try { await new Promise<void>((resolve, reject) => { const timer = setTimeout(() => { void stop(child).then(() => reject(new Error("Agent install timed out.")), reject); }, 120_000); child.once("error", error => { clearTimeout(timer); reject(error); }); child.once("close", code => { clearTimeout(timer); code === 0 ? resolve() : reject(new Error("Agent package installation failed.")); }); }); }
    finally { await stop(child); await wrapped.release(); }
  }
  async #launch(input: Parameters<ConstructorParameters<typeof ExternalModel>[0]["launch"]>[0]) {
    const options = this.#options, id = (input.request.model ?? "").slice(9), beforeSelection = this.#admission(id), selected = await this.#command(input.request.model ?? "");
    if (!await this.registry.noticeAccepted(id, selected.fingerprint)) throw new Error("External source changed after notice acknowledgement; start a new turn and review it again.");
    const admission = this.#admission(id); if (admission !== beforeSelection) throw new Error("External authority changed during selection.");
    const profile = this.#profile(selected.hosts, selected.localServers), env = externalEnvironment(process.env);
    input.signal.throwIfAborted();
    const wrap = async (target: Parameters<Sandbox["wrap"]>[0], terminalProfile: SandboxProfile, info: Parameters<Sandbox["wrap"]>[2]) => {
      if (this.#admission(id) !== admission) throw new Error("External agent admission changed.");
      const wrapped = await options.sandbox.wrap(target, terminalProfile, info);
      if (!wrapped.sandboxed) { await wrapped.release(); throw new Error("External agents require an available OS sandbox."); }
      try { input.signal.throwIfAborted(); if (this.#admission(id) !== admission) throw new Error("External admission changed during sandbox startup."); } catch (error) { await wrapped.release(); throw error; }
      return wrapped;
    };
    const wrapped = process.platform === "win32"
      ? await stageOfflinePeer(selected, profile, options.directory)
      : await wrap({ file: selected.command, args: selected.args, cwd: options.workspace, env }, profile, { label: `external:${input.request.model!.slice(9)}`, sessionId: input.request.sessionId });
    const offline = "identity" in wrapped ? wrapped : undefined;
    const processes = new ProcessManager({ workspace: new Workspace(options.workspace), sandbox: { wrap }, profile: () => profile, secrets: new SecretReferences({ lookups: [], known: { remember: () => {} } }), env, redact: options.redact });
    this.#callbacks.set(input.request.turnId, externalCallbacks({ workspace: options.workspace, tools: options.tools, processes, rememberRead: (session, file, content) => options.edits?.rememberRead(session, file, content), admitted: path => !options.exclusion.excluded(path).excluded && options.policy.evaluate({ kind: "read", target: path }).decision !== "deny" }));
    const execution = options.journal.toolCallsForTurn(input.request.turnId).filter(call => call.name === "acp_execution").at(-1);
    let child: ReturnType<typeof spawnOwnedAgent>;
    let guardian: ReturnType<typeof startOfflineGuardian> | undefined, prompted = false;
    try {
      if (!execution) throw new Error("External execution has no durable launch receipt.");
      if (!await this.registry.noticeAccepted(id, selected.fingerprint, offline?.identity)) throw new Error("External command changed before launch; review its notice again.");
      input.signal.throwIfAborted();
      if (this.#admission(id) !== admission) throw new Error("External admission changed before launch.");
      const record = (guardianPid: number) => options.journal.updateToolCall(execution.id, { status: "running", output: JSON.stringify({ ownerPid: process.pid, guardianPid }) });
      if ("identity" in wrapped) { guardian = startOfflineGuardian(wrapped.root, record); child = guardian.child; }
      else child = spawnOwnedAgent(wrapped, record);
    } catch (error) { this.#callbacks.delete(input.request.turnId); await processes.close(); await wrapped.release(); throw error; }
    child.stderr.resume(); // No raw vendor stderr, credentials or paths enter Core's logs.
    let cleanup: Promise<void> | undefined;
    const dispose = (): Promise<void> => {
      if (cleanup) return cleanup;
      clearInterval(monitor); this.#callbacks.delete(input.request.turnId);
      cleanup = (async () => {
        await stop(child, guardian?.closed);
        try {
          await processes.close();
          if (offline && prompted && !input.signal.aborted) {
            await importAdditions(offline.cwd, options.workspace, target =>
              !input.signal.aborted && this.#admission(id) === admission && offline.writable(target) &&
              !options.exclusion.excluded(target).excluded &&
              options.policy.evaluate({ kind: "read", target }).decision !== "deny" &&
              options.policy.evaluate({ kind: "write", target }).decision !== "deny",
            async names => {
              if (!options.snapshot || !await this.registry.noticeAccepted(id, selected.fingerprint, offline.identity))
                throw new Error("Offline ACP review authority changed.");
              await options.snapshot.assertVisibleAdditions(names);
            });
          }
        } finally { await wrapped.release(); }
      })();
      this.#cleanups.add(cleanup); void cleanup.finally(() => this.#cleanups.delete(cleanup!)).catch(() => {}); return cleanup;
    };
    const client = new AcpClient({
      cwd: offline?.cwd ?? options.workspace, terminal: !offline,
      stream: ndJsonStream(Writable.toWeb(child.stdin), boundedInput(Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>)),
      update: input.update, authenticate: methods => this.#authenticate(input.request, input.signal, methods),
      callback: async (method: AcpCallback, params) => {
        if (this.#admission(id) !== admission) throw new Error("External admission changed.");
        const mapped = offline ? offlineCallback(method, params, offline.cwd, options.workspace) : params;
        if (offline && method === "fs/write_text_file" && !offline.writable(String(mapped.path))) throw new Error("Protected ACP target.");
        const result = await input.callback(method, mapped);
        if (this.#admission(id) !== admission) throw new Error("External admission changed before returning its callback.");
        return result;
      }, dispose: () => { void dispose().catch(() => {}); },
    });
    const monitor = setInterval(() => { try { if (this.#admission(id) !== admission) this.model.release(input.request.turnId); } catch { this.model.release(input.request.turnId); } }, 500); monitor.unref();
    child.once("error", () => client.close());
    const abort = () => client.close(); input.signal.addEventListener("abort", abort, { once: true });
    try { await client.initialize(); }
    catch (error) { await dispose(); if (guardian?.problem()) throw new Error(guardian.problem()); throw error; }
    return {
      prompt: (content: Parameters<AcpClient["prompt"]>[0], signal: AbortSignal) => {
        signal.throwIfAborted();
        if (offline && this.#admission(id) !== admission) throw new Error("External admission changed before dispatch.");
        prompted = true;
        return client.prompt(content, signal);
      },
      close: async () => { input.signal.removeEventListener("abort", abort); client.close(); await dispose(); },
    };
  }
  async #capture(request: ModelRequest, recovering = false): Promise<string[]> {
    const { journal, snapshot } = this.#options, checkpoint = journal.getCheckpoint(request.turnId);
    if (!recovering && journal.getTurn(request.turnId)?.state === "awaiting_user") { this.#options.engine()?.turns.interruptExternalTurn(request.turnId, "External agent disconnected before its pending request settled."); this.model.release(request.turnId); }
    if (!snapshot || !checkpoint) throw new Error("External turn checkpoint is unavailable.");
    const after = await snapshot.track(), files = (await snapshot.diffFull(checkpoint.tree, after)).map(file => file.file).filter(file => { const absolute = join(this.#options.workspace, file); return !this.#options.exclusion.excluded(absolute).excluded && this.#options.policy.evaluate({ kind: "read", target: absolute }).decision !== "deny"; });
    const execution = journal.toolCallsForTurn(request.turnId).filter(call => call.name === "acp_execution").at(-1);
    if (execution?.status === "running") journal.updateToolCall(execution.id, { status: recovering ? "interrupted" : "completed", output: recovering ? "External execution interrupted; no replay." : "External process closed; direct edits captured.", isError: recovering, endedAt: new Date().toISOString() });
    if (!files.length) return [];
    const id = defaultIds(Date.now).toolCall(), at = new Date().toISOString(), name = "acp_direct_changes", output = "External disk edits captured in Changes.";
    const step = journal.getTurn(request.turnId)?.step ?? request.step, position = journal.toolCallsForStep(request.turnId, step).length;
    journal.insertToolCalls([{ id, turnId: request.turnId, step, position, providerCallId: id, name, args: {}, effect: "read-only", idempotencyKey: id, status: "completed", output, isError: false, editedFiles: files, createdAt: at, startedAt: at, endedAt: at }]);
    this.#options.engine()?.events.emit({ type: "turn.tool_call", data: { sessionId: request.sessionId, turnId: request.turnId, toolCallId: id, name, status: "completed" } });
    this.#options.engine()?.events.emit({ type: "mermaide.review", data: { sessionId: request.sessionId, turnId: request.turnId } });
    return [];
  }
  async #waitExecutionsClosed(executions: readonly ToolCallRecord[]): Promise<void> {
    for (const execution of executions) {
      if (execution.status !== "running" || !execution.output?.startsWith("{")) continue;
      const receipt = z.object({ guardianPid: z.number().int().positive(), ownerPid: z.number().int().positive() }).safeParse(JSON.parse(execution.output));
      if (!receipt.success) throw new Error("External process ownership is unavailable.");
      const deadline = Date.now() + 5000;
      for (;;) {
        let alive = true;
        try { process.kill(receipt.data.guardianPid, 0); } catch (error) { if ((error as NodeJS.ErrnoException).code === "ESRCH") alive = false; }
        if (!alive) break;
        if (Date.now() >= deadline) throw new Error("Previous external process termination could not be confirmed.");
        await new Promise(resolve => setTimeout(resolve, 25));
      }
    }
  }
  /** Reconcile before native recovery: never retain a dead agent's approval or replay its callbacks/hooks. */
  async recoverExecutions(): Promise<{ interrupted: string[]; uncaptured: string[] }> {
    const interrupted: string[] = [], uncaptured: string[] = [];
    for (const turn of this.#options.journal.listByStates(["queued", "preparing", "calling_model", "running_tools", "awaiting_user"])) {
      if (!turn.model?.startsWith("external/")) continue;
      const executions = this.#options.journal.toolCallsForTurn(turn.id).filter(call => call.name === "acp_execution");
      if (!executions.length) continue;
      try {
        await this.#waitExecutionsClosed(executions);
        await this.#capture({ sessionId: turn.sessionId, turnId: turn.id, step: turn.step, messages: [], tools: [], model: turn.model }, true);
      } catch { uncaptured.push(turn.id); }
      const result = this.#options.engine()?.turns.interruptExternalTurn(turn.id, uncaptured.includes(turn.id) ? "External execution was interrupted. Its process or checkpoint comparison is unavailable; review disk changes manually." : "External execution was interrupted by a Core restart; its effects will not be replayed.");
      if (!result?.ok) throw new Error("Core could not reconcile an interrupted external execution.");
      interrupted.push(turn.id);
    }
    return { interrupted, uncaptured };
  }
  async close(): Promise<void> { await this.model.close(); await Promise.all(this.#cleanups); }
}
