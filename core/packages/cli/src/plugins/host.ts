import { pluginFetch } from "./network.ts";
import type { Egress } from "@mermaide/egress";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { z } from "zod";
import { type Sandbox, type SandboxProfile } from "@mermaide/sandbox";
import type { ToolAction, ToolContext, ToolOutput } from "@mermaide/engine";
import type { PluginCapabilities } from "./capabilities.ts";
export interface PluginOperation { readonly actions: readonly ToolAction[]; run(): Promise<ToolOutput>; }
export interface PluginBroker {
  prepare(name: string, args: unknown, context: ToolContext, caps: PluginCapabilities): PluginOperation;
  secret(name: string, context: ToolContext, caps: PluginCapabilities): Promise<string>;
  network(host: string, port: number, context: ToolContext, caps: PluginCapabilities): Promise<boolean>;
}
export const PluginMetadata = z.array(z.object({ name: z.string().regex(/^[a-zA-Z][a-zA-Z0-9_]{0,31}$/), description: z.string().min(1).max(2000), inputSchema: z.record(z.string(), z.unknown()), kind: z.enum(["tool","provider","hook","connector","context","usage"]).default("tool"), trigger: z.enum(["PreToolUse","PostToolUse","UserPromptSubmit","Stop","PreCompact","SessionStart","PreTaskExec","PostTaskExec"]).optional() }).strict()).min(1).max(32).refine(tools => new Set(tools.map(tool => tool.name)).size === tools.length);
const Output = z.object({ output: z.string().max(1024 * 1024), isError: z.boolean().optional() }).strict();
const Request = z.object({ jsonrpc: z.literal("2.0"), id: z.string().max(100), method: z.enum(["tool", "secret", "fetch"]), params: z.record(z.string(), z.unknown()) }).strict();
const Reply = z.union([z.object({ jsonrpc: z.literal("2.0"), id: z.literal("h:1"), result: z.unknown() }).strict(), z.object({ jsonrpc: z.literal("2.0"), id: z.literal("h:1"), error: z.object({ code: z.number(), message: z.string().max(200) }).strict() }).strict()]);
export interface HostInput { readonly sandbox: Sandbox; readonly egress?: Egress; readonly caps: PluginCapabilities; readonly package: string; readonly worker: string; readonly main: string; readonly broker: PluginBroker; readonly redact: (text: string) => string; readonly timeoutMs?: number; readonly warn?: (message:string)=>void; }
/** The permission flags supplement the OS profile; they are not a hostile-code boundary. */
export const runtimeReads = (node: string): string[] => [node, "/System/Library", "/System/Volumes/Preboot/Cryptexes/OS/System/Library", "/System/Volumes/Preboot/Cryptexes/OS/usr/lib", "/usr/lib", "/usr/share", "/usr/bin", "/Library/Apple", "/opt/homebrew/Cellar", "/opt/homebrew/opt", "/opt/homebrew/lib", "/dev/null", "/dev/urandom"];
interface HostReply { readonly value: unknown; readonly editedFiles: readonly string[]; }
export class PluginHost {
  #active: AbortController | undefined;
  #context:Pick<ToolContext,"sessionId"|"turnId"|"callId">|undefined;
  #pending: Promise<HostReply> | undefined;
  #closed = false;
  readonly input: HostInput;
  constructor(input: HostInput) { this.input = input; }
  busy():boolean {return !!this.#active;}
  activeCall():Pick<ToolContext,"sessionId"|"turnId"|"callId">|undefined{return this.#context?{...this.#context}:undefined;}
  async metadata(): Promise<z.infer<typeof PluginMetadata>> {
    const value=(await this.#call("metadata")).value;
    const metadata=PluginMetadata.parse(value);
    if(Array.isArray(value)&&value.some(item=>!Object.hasOwn(item,"kind")))this.input.warn?.("Deprecated legacy tools export since 1.0.0. Use @mermaide/plugin-api definePlugin. Removal requires a new major after a minor release with this warning.");
    return metadata;
  }
  async invoke(name: string, args: unknown, context: ToolContext): Promise<ToolOutput> {
    const reply = await this.#call("invoke", { name, args }, context);
    const parsed = Output.safeParse(reply.value);
    const output = parsed.success ? parsed.data : { output: "Plugin returned an invalid result. Review Changes.", isError: true };
    let text:string,failed=output.isError;
    try{text=this.#redact(output.output);}catch{text="Plugin output exceeded structured depth limits. Review Changes.";failed=true;}
    return { output:text, ...(failed === undefined ? {} : { isError:failed }), ...(reply.editedFiles.length ? { editedFiles: reply.editedFiles } : {}) };
  }
  #redact(text:string):string {
    const clean=(value:unknown,depth=0):unknown=>{
      if(depth>32)throw Error("Plugin output depth limit.");
      if(typeof value==="string")return this.input.redact(value);
      if(Array.isArray(value))return value.map(item=>clean(item,depth+1));
      if(value&&typeof value==="object")return Object.fromEntries(Object.entries(value).map(([key,item])=>[this.input.redact(key),clean(item,depth+1)]));
      return value;
    };
    let value:unknown;try{value=JSON.parse(text);}catch{return this.input.redact(text);}
    const redacted=clean(value);
    return JSON.stringify(redacted)===JSON.stringify(value)?text:JSON.stringify(redacted);
  }
  async close(): Promise<void> { this.#closed = true; this.#active?.abort(); await this.#pending?.catch(() => {}); }
  async #call(method: "metadata" | "invoke", params?: { name: string; args: unknown }, context?: ToolContext): Promise<HostReply> {
    if (this.#closed) throw Error("Plugin host closed.");
    if (this.#active) throw Error("Plugin invocation already active (busy).");
    const controller = new AbortController(); this.#active = controller; this.#context=context?{sessionId:context.sessionId,turnId:context.turnId,callId:context.callId}:undefined;
    const abort = () => controller.abort(); context?.signal.addEventListener("abort", abort, { once: true }); if (context?.signal.aborted) abort();
    const pending = this.#run(method, params, context ? { ...context, signal: controller.signal } : undefined, controller);
    this.#pending = pending;
    try { return await pending; } finally { controller.abort(); context?.signal.removeEventListener("abort", abort); this.#active = undefined; this.#context=undefined; this.#pending = undefined; }
  }
  async #run(method: "metadata" | "invoke", params: { name: string; args: unknown } | undefined, context: ToolContext | undefined, controller: AbortController): Promise<HostReply> {
    const { input } = this, nonce = randomBytes(16).toString("hex");
    const profile: SandboxProfile = { restricted: { readable: [input.package, input.worker, ...runtimeReads(process.execPath)], executables: [process.execPath] }, writable: [], readOnly: [], denyRead: { home: input.package, patterns: [], paths: [] }, network: { kind: "none" } };
    const wrapped = await input.sandbox.wrap({ file: process.execPath, args: ["--permission", "--no-warnings", "--max-old-space-size=128", `--allow-fs-read=${input.package}`, `--allow-fs-read=${input.worker}`, input.worker, input.main], cwd: input.package, env: { OPENSSL_CONF: "/dev/null", HOME: input.package, PATH: "/usr/bin:/bin" } }, profile, { label: "plugin", ...(context ? { sessionId: context.sessionId } : {}) });
    let serial: Promise<void> = Promise.resolve();
    const edited = new Set<string>();
    let networkAdmissions = 0;
    const networkBroker: PluginBroker = { ...input.broker, network: async (...args) => ++networkAdmissions <= 16 && await input.broker.network(...args) };
    try {
      if (controller.signal.aborted) throw Error("Plugin invocation aborted.");
      return await new Promise<HostReply>((resolve, reject) => {

        const child = spawn(wrapped.command, [...wrapped.args], { cwd: wrapped.cwd, env: { ...wrapped.env }, stdio: ["pipe", "pipe", "pipe"] });
        let buffer = Buffer.alloc(0), total = 0, stderr = 0, requests = 0, settled = false, completed = false;
        const seen = new Set<string>();
        const fail = (message = "Plugin protocol or process failed.") => { if (settled) return; settled = true; controller.abort(); child.kill("SIGKILL"); reject(Error(message)); };
        const killed = () => { if (!completed) fail("Plugin invocation aborted or timed out."); else child.kill("SIGKILL"); };
        controller.signal.addEventListener("abort", killed, { once: true });
        const timer = setTimeout(() => fail("Plugin invocation timed out."), method === "metadata" ? 5000 : Math.min(input.timeoutMs ?? 25000, 25000)); timer.unref();
        const send = (value: unknown) => { if (settled || controller.signal.aborted || child.stdin.destroyed) return; const line = JSON.stringify(value) + "\n"; const bytes = Buffer.byteLength(line); total += bytes; if (bytes > 1024 * 1024 || total > 8 * 1024 * 1024) return fail(); child.stdin.write(line); };
        child.stdin.on("error", () => fail()); child.on("error", () => fail());
        child.stderr.on("data", (chunk: Buffer) => { stderr += chunk.length; if (stderr > 65536) fail(); });
        child.stdout.on("data", (chunk: Buffer) => {
          if (settled || completed) return;
          total += chunk.length; if (total > 8 * 1024 * 1024) return fail();
          buffer = Buffer.concat([buffer, chunk]);
          for (;;) {
            const end = buffer.indexOf(10); if (end < 0) { if (buffer.length > 1024 * 1024) fail(); break; }
            const frame = buffer.subarray(0, end); buffer = buffer.subarray(end + 1); if (frame.length > 1024 * 1024) return fail();
            let value: unknown; try { value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(frame)); } catch { return fail(); }
            const reply = Reply.safeParse(value);
            if (reply.success) {
              if (completed || buffer.length) return fail(); completed = true;
              serial = serial.then(() => { if (controller.signal.aborted) return; if ("error" in reply.data) return fail("Plugin operation failed."); const result = reply.data.result; settled = true; controller.abort(); child.kill("SIGKILL"); child.once("close", () => resolve({ value: result, editedFiles: [...edited] })); });
              continue;
            }
            const request = Request.safeParse(value);
            if (!request.success || !context || completed || ++requests > 64 || !request.data.id.startsWith(`p:${nonce}:`) || seen.has(request.data.id) || request.data.params.nonce !== nonce) return fail();
            const item = request.data; seen.add(item.id);
            serial = serial.then(async () => {
              if (controller.signal.aborted) return;
              try {
                let result: unknown;
                if (item.method === "fetch") { if (!input.egress) throw Error("Plugin Egress unavailable."); result = await pluginFetch(item.params.request, { egress: input.egress, caps: input.caps, broker: networkBroker, context }); }
                else if (item.method === "secret") { const name = z.string().parse(item.params.name); input.caps.assertSecret(name); result = await input.broker.secret(name, context, input.caps); }
                else { const name = z.string().parse(item.params.name); if (!["read", "write", "edit", "apply_patch", "shell", "data_read", "data_write"].includes(name)) throw Error(); const operation = input.broker.prepare(name, item.params.args, context, input.caps); input.caps.assertActions(operation.actions); if (controller.signal.aborted) return; const native = await operation.run(); for (const file of native.editedFiles ?? []) edited.add(file); result = { output: input.redact(native.output), ...(native.isError === undefined ? {} : { isError: native.isError }) }; input.caps.assertActions(operation.actions); }
                if (!controller.signal.aborted) send({ jsonrpc: "2.0", id: item.id, result });
              } catch { send({ jsonrpc: "2.0", id: item.id, error: { code: -32001, message: "Plugin capability or Core policy denied this request." } }); }
            }).catch(() => fail());
          }
        });
        child.once("close", () => { clearTimeout(timer); controller.signal.removeEventListener("abort", killed); if (!settled) fail("Plugin process exited before completing."); });
        send({ jsonrpc: "2.0", id: "h:1", method, params: { ...params, nonce } });
      });
    } catch (error) {
      controller.abort(); await serial;
      if (method === "invoke" && edited.size) return { value: { output: "Plugin stopped after Core edits. Review Changes before continuing.", isError: true }, editedFiles: [...edited] };
      throw error;
    } finally { controller.abort(); await serial; await wrapped.release(); }
  }
}
