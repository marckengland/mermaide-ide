import { randomUUID } from "node:crypto";
import { wrapUntrusted } from "@mermaide/policy";
import type { ModelClient, ModelEvent, ModelRequest, Tool, ToolContext, ToolOutput } from "@mermaide/engine";
import type { ToolCallRecord } from "@mermaide/storage";
import type { AcpContent, AcpUpdate } from "@mermaide/acp";
import { ExternalUsage, externalUsageSummary, type ExternalUsageReport } from "./usage.ts";
export interface ExternalOperation { tool: Tool; args: unknown; response(output: ToolOutput): unknown; denied?(): unknown }
interface Peer { prompt(content: AcpContent[], signal: AbortSignal): Promise<{ stopReason: string; usage?: unknown }>; close(): void | Promise<void> }
interface Options {
  before(request: ModelRequest, signal: AbortSignal, continuing: boolean): Promise<void>;
  after(request: ModelRequest): Promise<string[]>;
  interrupt?(request: ModelRequest): void;
  usage?(request: ModelRequest, report: ExternalUsageReport): void | Promise<void>;
  journal(turnId: ModelRequest["turnId"]): readonly ToolCallRecord[];
  prepare(method: string, params: Readonly<Record<string, unknown>>, request: ModelRequest): ExternalOperation;
  launch(input: { request: ModelRequest; signal: AbortSignal; callback(method: string, params: Readonly<Record<string, unknown>>): Promise<unknown>; update(update: AcpUpdate): void }): Promise<Peer>;
}
interface Operation { token: string; prepared: ExternalOperation; issued: boolean; remote: boolean; result?: ToolOutput; settled?: ToolOutput; resolve(value: unknown): void; reject(error: Error): void }
interface Lease {
  beforeDispatch?:(()=>void)|undefined;request: ModelRequest; controller: AbortController; peer?: Peer; events: ModelEvent[]; operations: Operation[]; wake?: () => void;
  done: boolean; ended: boolean; closing: boolean; prepared: boolean; error?: unknown; emitted: number; task?: Promise<void>;
  historyLength: number; continuation: AcpContent[]; executing: Set<Promise<ToolOutput>>; usage: ExternalUsage;
}
const reportTool: Tool = { name: "acp_report", description: "External agent report", effect: "read-only", timeoutMs: 1000, inputSchema: {}, run: async args => ({ output: JSON.stringify(args) }) };
const inputText = (request: ModelRequest, from = 0, continuation = false): AcpContent[] => request.messages.slice(from).flatMap(message => {
  if (continuation && message.role !== "user") return [];
  const text = message.content.flatMap(part => part.type === "text" ? [part.text] : part.type === "reference" ? [`${part.label}\n${part.text}`] : !continuation && part.type === "tool-result" ? [`Prior Core tool result (not an active remote handle):\n${part.output}`] : []).join("\n");
  return text ? [{ type: "text" as const, text: `${message.role}: ${text}` }] : [];
});
/** Private callback leases; all execution still crosses Core's ordinary journalled tool pipeline. */
export class ExternalModel implements ModelClient {
  readonly #options: Options;
  readonly #leases = new Map<string, Lease>();
  readonly #retiring = new Set<Promise<void>>();
  #closed = false;
  readonly tool: Tool;
  constructor(options: Options) {
    this.#options = options;
    this.tool = {
      name: "acp", description: "Execute a callback belonging to the active external ACP turn.", effect: "side-effect", parallel: false, usesProcess: true, timeoutMs: 300_000,
      inputSchema: { type: "object", properties: { token: { type: "string" }, tool: { type: "string" }, input: {} }, required: ["token"], additionalProperties: false },
      effectFor: args => { const op = this.#operation(args); return op?.prepared.tool.effectFor?.(op.prepared.args) ?? op?.prepared.tool.effect ?? "side-effect"; },
      actionsUnknown: args => { const op = this.#operation(args); return op !== undefined && !op.prepared.tool.permissions; },
      permissions: args => { const op = this.#operation(args); return op?.prepared.tool.permissions?.(op.prepared.args); },
      hookCall: args => { const op = this.#operation(args); return op ? { name: op.prepared.tool.name, args: op.prepared.args } : undefined; },
      settled: (args, context, result) => {
        const lease = this.#leases.get(context.turnId), op = this.#operation(args);
        if (!lease || lease.closing || lease.request.sessionId !== context.sessionId || !op || !lease.operations.includes(op)) return;
        op.settled = result;
        if (result.feedback) lease.continuation.push({ type: "text", text: `Core hook feedback (untrusted output):\n${wrapUntrusted(result.feedback)}` });
      },
      run: (args, context) => this.#run(args, context),
    };
  }
  #operation(args: unknown): Operation | undefined {
    if (!args || typeof args !== "object" || !("token" in args) || typeof args.token !== "string") return;
    for (const lease of this.#leases.values()) { if (!lease.closing) { const op = lease.operations.find(value => value.token === args.token); if (op) return op; } }
    return;
  }
  async #run(args: unknown, context: ToolContext): Promise<ToolOutput> {
    const lease = this.#leases.get(context.turnId), op = this.#operation(args);
    if (!lease || lease.closing || (lease.ended && op?.remote) || lease.controller.signal.aborted || context.sessionId !== lease.request.sessionId || !op || !lease.operations.includes(op) || op.result) return { output: "External callback is no longer active.", isError: true };
    const executing = Promise.resolve().then(() => op.prepared.tool.run(op.prepared.args, context)); lease.executing.add(executing);
    try { const result = await executing; context.signal.throwIfAborted(); lease.controller.signal.throwIfAborted(); op.result = result; return result; }
    finally { lease.executing.delete(executing); }
  }
  #wake(lease: Lease): void { lease.wake?.(); delete lease.wake; }
  #enqueue(lease: Lease, prepared: ExternalOperation, remote = false): Promise<unknown> {
    if (lease.closing || lease.operations.length >= 256) return Promise.reject(new Error("External callback lease is unavailable or full."));
    return new Promise((resolve, reject) => { lease.operations.push({ token: randomUUID(), prepared, issued: false, remote, resolve, reject }); this.#wake(lease); });
  }
  #update(lease: Lease, notification: AcpUpdate): void {
    if (lease.closing) return;
    const update = notification.update;
    lease.usage.update(update);
    if (update.sessionUpdate === "agent_message_chunk" || update.sessionUpdate === "agent_thought_chunk") {
      if (update.content.type === "text") {
        lease.emitted += update.content.text.length; if (lease.emitted > 4_194_304) { this.release(lease.request.turnId); return; }
        lease.events.push({ type: update.sessionUpdate === "agent_message_chunk" ? "text-delta" : "reasoning-delta", text: update.content.text });
      }
    } else if (update.sessionUpdate === "plan") {
      void this.#enqueue(lease, this.#options.prepare("session/plan", update, lease.request)).catch(() => {});
    } else if (["tool_call", "tool_call_update"].includes(update.sessionUpdate)) {
      void this.#enqueue(lease, { tool: reportTool, args: update, response: () => ({}) }).catch(() => {});
    }
    this.#wake(lease);
  }
  #settle(lease: Lease): void {
    const records = this.#options.journal(lease.request.turnId);
    for (const op of [...lease.operations]) {
      if (!op.issued) continue;
      const record = records.find(call => call.providerCallId === op.token);
      if (!record || !["completed", "failed", "denied", "interrupted", "aborted"].includes(record.status)) throw new Error("External callback has no settled Core journal receipt.");
      lease.operations.splice(lease.operations.indexOf(op), 1);
      if (record.status === "completed" && !record.isError && op.result) {
        // Legacy in-process hosts can still supply a small JSON journal value. Production supplies the private, full redacted settlement.
        try { op.resolve(op.prepared.response(op.settled ?? { ...op.result, output: record.output ?? "" })); }
        catch { op.reject(new Error("The settled Core result cannot be returned as an ACP response.")); }
      } else if (op.prepared.denied) op.resolve(op.prepared.denied());
      else op.reject(new Error("Core denied or failed the external callback."));
    }
  }
  #start(request: ModelRequest, continuing: boolean,beforeDispatch?:()=>void): Lease {
    const lease: Lease = { request,beforeDispatch, controller: new AbortController(), events: [], operations: [], done: false, ended: false, closing: false, prepared: false, emitted: 0, historyLength: request.messages.length, continuation: [], executing: new Set(), usage: new ExternalUsage() };
    this.#leases.set(request.turnId, lease);
    // Schedule after installing both the lease and task promise, so cancellation during admission can retire it.
    const retiring = [...this.#retiring];
    lease.task = Promise.resolve().then(async () => {
      try {
        await Promise.all(retiring); lease.controller.signal.throwIfAborted();
        if (this.#closed) throw new Error("External runtime is closed.");
        await this.#options.before(request, lease.controller.signal, continuing);
        lease.controller.signal.throwIfAborted();
        if (!continuing && request.step !== 1) throw new Error("This external turn was interrupted. Start a new turn; external effects are never replayed after restart.");
        lease.prepared = true;
        const peer = await this.#options.launch({ request, signal: lease.controller.signal, callback: (method, params) => this.#enqueue(lease, this.#options.prepare(method, params, request), true), update: update => this.#update(lease, update) });
        lease.peer = peer; lease.controller.signal.throwIfAborted();
        let content: AcpContent[] = [...(request.system || request.systemTurn ? [{ type: "text" as const, text: `Mermaide workspace guidance:\n${request.system ?? ""}\n${request.systemTurn ?? ""}` }] : []), ...inputText(request)];
        for (;;) {
          let result: Awaited<ReturnType<Peer["prompt"]>> | undefined;
          let report: ExternalUsageReport | undefined;
          try { lease.beforeDispatch?.();result = await peer.prompt(content, lease.controller.signal); }
          finally {
            if (this.#options.usage) { report = lease.usage.finish(result?.usage); await this.#options.usage(request, report); }
          }
          if (report) {
            const output = externalUsageSummary(report);
            void this.#enqueue(lease, { tool: { ...reportTool, name: "acp_usage", permissions: () => [], run: async () => ({ output }) }, args: {}, response: () => ({}) }).catch(() => {});
          }
          if (!["end_turn", "refusal"].includes(result.stopReason)) throw new Error("External agent stopped before completing its turn. Review Changes before starting another turn.");
          if (!lease.continuation.length) break;
          content = lease.continuation.splice(0);
        }
      } catch (error) { lease.error = error; }
      finally {
        lease.ended = true;
        try { await lease.peer?.close(); } catch (error) { lease.error = error; }
        await Promise.allSettled([...lease.executing]);
        if (lease.prepared) try {
          const editedFiles = await this.#options.after(request);
          if (editedFiles.length && !lease.closing) void this.#enqueue(lease, { tool: { ...reportTool, run: async () => ({ output: "External direct edits captured in Changes.", editedFiles }) }, args: {}, response: () => ({}) }).catch(() => {});
        } catch (error) { lease.error = error; }
        lease.done = true; this.#wake(lease);
      }
    });
    return lease;
  }
  async *stream(request: ModelRequest, signal: AbortSignal,beforeDispatch?:()=>void): AsyncIterable<ModelEvent> {
    signal.throwIfAborted();
    let lease = this.#leases.get(request.turnId);
    if (lease && (lease.request.sessionId !== request.sessionId || lease.request.model !== request.model)) throw new Error("External turn ownership changed.");
    const abort = () => this.release(request.turnId); signal.addEventListener("abort", abort, { once: true });
    try {
      signal.throwIfAborted();
      if (lease?.done && !lease.error && !lease.operations.length) {
        const next = inputText(request, lease.historyLength, true);
        if (!next.length) throw new Error("External continuation has no new admitted input.");
        this.#leases.delete(request.turnId); lease = this.#start(request, true,beforeDispatch);
      } else if (!lease) lease = this.#start(request, false,beforeDispatch);
      if (request.messages.length > lease.historyLength) { lease.continuation.push(...inputText(request, lease.historyLength, true)); lease.historyLength = request.messages.length; }
      lease.beforeDispatch=beforeDispatch;this.#settle(lease);
      for (;;) {
        signal.throwIfAborted();
        while (lease.events.length) yield lease.events.shift()!;
        const queued = lease.operations.filter(op => !op.issued);
        if (queued.length) {
          for (const op of queued) { op.issued = true; yield { type: "tool-call", callId: op.token, name: "acp", args: { token: op.token, tool: op.prepared.tool.name, input: op.prepared.args } }; }
          signal.removeEventListener("abort", abort); yield { type: "finish", reason: "tool-calls" }; return;
        }
        if (lease.done) {
          if (lease.error) { const error = lease.error; this.release(request.turnId); throw error; }
          // Keep only the completed in-memory receipt until Core decides its Stop hooks and pending steers.
          signal.removeEventListener("abort", abort); yield { type: "finish", reason: "stop" }; return;
        }
        await new Promise<void>(resolve => { const timer = setTimeout(() => { delete lease!.wake; resolve(); }, 2000); lease!.wake = () => { clearTimeout(timer); resolve(); }; });
        if (!lease.events.length && !lease.operations.some(op => !op.issued) && !lease.done) yield { type: "keepalive" };
      }
    } catch (error) { this.release(request.turnId); throw error; }
    finally { signal.removeEventListener("abort", abort); }
  }
  release(turnId: string): void {
    const lease = this.#leases.get(turnId); if (!lease) return;
    lease.closing = true; this.#leases.delete(turnId);
    if (!lease.done) this.#options.interrupt?.(lease.request);
    lease.controller.abort(); void Promise.resolve(lease.peer?.close()).catch(() => {});
    if (lease.task) { this.#retiring.add(lease.task); void lease.task.finally(() => this.#retiring.delete(lease.task!)).catch(() => {}); }
    for (const op of lease.operations.splice(0)) op.reject(new Error("External turn ended."));
    this.#wake(lease);
  }
  async stopAll(): Promise<void> { for (const id of [...this.#leases.keys()]) this.release(id); await Promise.all(this.#retiring); }
  async close(): Promise<void> { this.#closed = true; await this.stopAll(); }
}
