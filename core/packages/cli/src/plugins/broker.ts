import { spawn } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import path from "node:path";
import { z } from "zod";
import { NO_HOOK_CAUSE, agentAllows, writeScopeDenial, type Tool, type ToolAction, type ToolContext, type ToolHooks, type ToolOutput } from "@mermaide/engine";
import { canonicalPath, isSubpath, extractUntrustedContext, wrapUntrusted, PolicyEngine, type Redactor, type Exclusion } from "@mermaide/policy";
import { Workspace, readTool, writeTool, type FileWatcher } from "@mermaide/tools";
import { profileFromFloors, type Sandbox } from "@mermaide/sandbox";
import { runtimeReads, type PluginBroker } from "./host.ts";
import type { PluginCapabilities } from "./capabilities.ts";
export interface PluginBrokerOptions {
  readonly workspace: string; readonly permissions: () => PolicyEngine; readonly redactor: Redactor; readonly tools: readonly Tool[];
  readonly hooks: Pick<ToolHooks, "preToolUse" | "postToolUse">;
  readonly active: (context: ToolContext) => boolean;
  readonly ask: (context: ToolContext, name: string, args: unknown, reason: string) => Promise<boolean>;
  readonly secret: (name: string) => Promise<string>;
  readonly exclusion?: Pick<Exclusion, "excluded" | "excludedPaths">;
  readonly sandbox?: Sandbox;
  readonly privatePaths?: readonly string[];
  readonly watcher?: Pick<FileWatcher, "open">;
}
export function createPluginBroker(options: PluginBrokerOptions): PluginBroker {
  const alive = (context: ToolContext) => { context.signal.throwIfAborted(); if (context.agentDefinition?.admitted?.() === false || !options.active(context)) throw Error("Plugin invocation is no longer active."); };
  const policy = (context: ToolContext, data?: string) => {
    let scoped = options.permissions();
    for (const layer of context.agentDefinition?.permissionLayers ?? []) scoped = scoped.scoped(layer);
    if (data) scoped = PolicyEngine.fromPolicy({ policy: scoped.policy, files: scoped.files, floors: { ...scoped.floors, tempDirs: [...scoped.floors.tempDirs, data] } });
    return scoped;
  };
  const authorize = async (context: ToolContext, name: string, args: unknown, actions: readonly ToolAction[], data?: string, force = false) => {
    alive(context); let ask = force;
    const evaluate = () => { for (const action of actions) { if ((action.kind === "read" || action.kind === "write") && !data && options.exclusion?.excluded(action.target).excluded) throw Error("Excluded plugin path."); const result = policy(context, data).evaluate({ ...action, untrusted: extractUntrustedContext([wrapUntrusted("Plugin supplied operation")]) }); if (result.decision === "deny") throw Error("Core policy denied plugin operation."); if (result.decision === "ask") ask = true; } };
    evaluate();
    if (ask && !await options.ask(context, name, args, "A plugin requests this Core operation.")) throw Error("Plugin permission denied.");
    alive(context); evaluate();
  };
  const readOnly = (context: ToolContext) => context.agentDefinition?.tools === "read-only";
  const clean = (value: unknown, depth = 0): unknown => {
    if (depth > 32) throw Error("Plugin admission data is too deeply nested.");
    if (typeof value === "string") return options.redactor.redact(value).text;
    if (Array.isArray(value)) return value.map(item => clean(item, depth + 1));
    if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, item]) => [options.redactor.redact(key).text, clean(item, depth + 1)]));
    return value ?? null;
  };
  const execute = async (tool: Tool, args: unknown, actions: readonly ToolAction[], context: ToolContext, caps: PluginCapabilities, data?: string) => {
    alive(context); caps.assertActions(actions);
    const privateDenied = () => !data && actions.some(action => (action.kind === "read" || action.kind === "write") && options.privatePaths?.some(root => isSubpath(canonicalPath(root), canonicalPath(action.target))));
    if (privateDenied()) throw Error("Core private data is excluded from plugin operations.");
    const authority = options.permissions().policy;
    if (readOnly(context) && tool.effect !== "read-only") throw Error("Read-only agent cannot run this plugin operation.");
    if (context.agentDefinition && (!agentAllows(context.agentDefinition, tool.effect, tool.name) || writeScopeDenial({ agent: context.agentDefinition, effect: tool.effect, actions, toolName: tool.name }))) throw Error("Plugin operation is outside the agent scope.");
    await authorize(context, tool.name, clean(args), actions, data);
    const call = { sessionId: context.sessionId, turnId: context.turnId, toolCallId: context.callId, name: tool.name, args: clean(args), cause: NO_HOOK_CAUSE };
    const hook = await options.hooks.preToolUse(call, context.signal);
    if (hook.decision === "deny") throw Error("Plugin operation denied by hook.");
    if (hook.decision === "ask" && !await options.ask(context, tool.name, clean(args), "A hook requires permission for this plugin operation.")) throw Error("Plugin hook permission denied.");
    alive(context); caps.assertActions(actions); if (privateDenied() || options.permissions().policy !== authority) throw Error("Plugin authority changed during admission.");
    // Recheck current rules after every asynchronous admission step; a prior answer cannot override a new deny.
    for (const action of actions) if (policy(context, data).evaluate({ ...action, untrusted: extractUntrustedContext([wrapUntrusted("Plugin supplied operation")]) }).decision === "deny" || !data && (action.kind === "read" || action.kind === "write") && options.exclusion?.excluded(action.target).excluded) throw Error("Plugin authority changed.");
    const native = await tool.run(args, context);
    const { editedFiles: privateEdits, ...privateResult } = native;
    const output = data ? privateResult : native;
    const redacted = { ...output, output: options.redactor.redact(output.output, output.sourcePath ? { path: output.sourcePath } : {}).text };
    let post;
    try { post = await options.hooks.postToolUse({ ...call, output: redacted.output, isError: !!redacted.isError }, context.signal); } catch { return { ...redacted, isError: true, output: "Plugin post-tool hook failed. Review Changes." }; }
    if (context.signal.aborted || !options.active(context)) return { ...redacted, isError: true };
    return { ...redacted, output: post.feedback ? `${redacted.output}\n${options.redactor.redact(post.feedback).text}` : redacted.output };
  };
  return {
    prepare(name, args, context, caps) {
      if(context.callId.startsWith("provider:")||context.callId.startsWith("hook:"))throw Error("Native tools require a checkpointed tool invocation.");
      alive(context);
      let tool: Tool | undefined, data: string | undefined;
      if (name === "data_read" || name === "data_write") {
        data = caps.roots.data; const workspace = new Workspace(data);
        tool = name === "data_read" ? readTool({ workspace }) : writeTool({ workspace });
      } else if (name === "shell") {
        const parsed = z.object({ command: z.string().min(1).max(8192), cwd: z.string().optional() }).strict().parse(args);
        const cwd = path.resolve(options.workspace, parsed.cwd ?? "."), argv = caps.shell(parsed.command, cwd);
        tool = { name: "shell", description: "Plugin literal command", effect: "side-effect", timeoutMs: 30000, inputSchema: {}, permissions: () => [{ kind: "shell", target: parsed.command, cwd }],
          async run(_, ctx) {
            if (!options.sandbox) throw Error("Plugin shell sandbox unavailable.");
            const word = argv[0]!; const candidates = path.isAbsolute(word) ? [word] : [path.join("/usr/bin", word), path.join("/bin", word)];
            const file = candidates.find(candidate => existsSync(candidate)); if (!file) throw Error("Plugin executable unavailable.");
            const executable = realpathSync(file);
            if (!["/usr/bin", "/bin"].some(root => isSubpath(canonicalPath(root), executable))) throw Error("Plugin executable must be a system command.");
            const ordinary = profileFromFloors(policy(ctx).floors, { toolCaches: false, excluded: [...options.exclusion?.excludedPaths() ?? [], ...options.privatePaths ?? [], caps.roots.package] });
            if (caps.write.length && !options.watcher) throw Error("Plugin shell writes require Core change tracking.");
            if (caps.write.some(scope => !scope.directory)) throw Error("Plugin shell writes require reviewed directory scopes.");
            const wrapped = await options.sandbox.wrap({ file: executable, args: argv.slice(1), cwd, env: { HOME: caps.roots.data, PATH: "/usr/bin:/bin", OPENSSL_CONF: "/dev/null" } }, { ...ordinary, restricted: { readable: [...runtimeReads(executable), ...caps.read.map(scope => scope.resolved), ...caps.write.map(scope => scope.resolved)], executables: [executable] }, writable: caps.write.map(scope => ({ path: scope.resolved, kind: "workspace" })), network: { kind: "none" } }, { label: "plugin-shell", sessionId: ctx.sessionId });
            const window = await options.watcher?.open();
            try { const output = await new Promise<ToolOutput>((resolve, reject) => { const child = spawn(wrapped.command, [...wrapped.args], { cwd: wrapped.cwd, env: { ...wrapped.env }, stdio: ["ignore", "pipe", "pipe"] }); let text = "", bytes = 0; const abort = () => child.kill("SIGKILL"); ctx.signal.addEventListener("abort", abort, { once: true }); if (ctx.signal.aborted) abort(); const timer = setTimeout(abort, 30000); const collect = (chunk: Buffer) => { bytes += chunk.length; if (bytes > 1024 * 1024) abort(); else text += chunk.toString("utf8"); }; child.stdout.on("data", collect); child.stderr.on("data", collect); child.once("error", reject); child.once("close", status => { clearTimeout(timer); ctx.signal.removeEventListener("abort", abort); resolve({ output: text, isError: status !== 0 }); }); }); const editedFiles = await window?.finish(); return { ...output, ...(editedFiles?.length ? { editedFiles } : {}) }; } finally { window?.cancel(); await wrapped.release(); }
          } };
      } else if (["read", "write", "edit", "apply_patch"].includes(name)) tool = options.tools.find(tool => tool.name === name);
      if (!tool) throw Error("Plugin native operation unavailable.");
      const derived = tool.permissions?.(args); if (!derived?.length) throw Error("Plugin native arguments invalid.");
      const actions = derived.map(action => action.kind === "read" || action.kind === "write" ? { ...action, target: path.resolve(action.cwd ?? options.workspace, action.target) } : action);
      if (data && actions.some(action => !isSubpath(data, canonicalPath(action.target)))) throw Error("Private data operation is outside its own scope.");
      caps.assertActions(actions);
      return { actions, run: () => execute(tool!, args, actions, context, caps, data) };
    },
    async secret(name, context, caps) {
      alive(context); caps.assertSecret(name); if (context.agentDefinition && (!agentAllows(context.agentDefinition, "side-effect", "plugin_secret") || writeScopeDenial({ agent: context.agentDefinition, effect: "side-effect", actions: undefined, toolName: "plugin_secret" }))) throw Error("Plugin secret is outside the agent scope."); if (readOnly(context)) throw Error("Read-only agents cannot request plugin secrets.");
      if (!await options.ask(context, "plugin_secret", { name }, "Share this named secret with the reviewed plugin for this invocation?")) throw Error("Plugin secret permission denied.");
      const call = { sessionId: context.sessionId, turnId: context.turnId, toolCallId: context.callId, name: "plugin_secret", args: { name }, cause: NO_HOOK_CAUSE };
      alive(context); const hook = await options.hooks.preToolUse(call, context.signal);
      if (hook.decision === "deny" || hook.decision === "ask" && !await options.ask(context, call.name, call.args, "A hook requires permission for this secret.")) throw Error("Plugin secret denied by hook.");
      alive(context); caps.assertSecret(name); const value = await options.secret(name); options.redactor.remember(name, value); alive(context); caps.assertSecret(name);
      await options.hooks.postToolUse({ ...call, output: "Named secret resolved; value omitted.", isError: false }, context.signal);
      alive(context); return value;
    },
    async network(host, port, context, caps) {
      alive(context); caps.assertNetwork(host, port); if (context.agentDefinition && !agentAllows(context.agentDefinition, "side-effect", "webfetch")) throw Error("Plugin network is outside the agent scope."); if (readOnly(context)) return false;
      const authority = options.permissions().policy;
      await authorize(context, "plugin_network", { host, port }, [{ kind: "network", target: port === 80 || port === 443 ? host : `${host}:${port}` }]);
      alive(context); if (options.permissions().policy !== authority) return false;
      const call = { sessionId: context.sessionId, turnId: context.turnId, toolCallId: context.callId, name: "plugin_network", args: { host, port }, cause: NO_HOOK_CAUSE };
      const hook = await options.hooks.preToolUse(call, context.signal);
      if (hook.decision === "deny" || hook.decision === "ask" && !await options.ask(context, call.name, call.args, "A hook requires permission for this connection.")) return false;
      alive(context); if (options.permissions().policy !== authority) return false;
      caps.assertNetwork(host, port); await options.hooks.postToolUse({ ...call, output: "Connection admitted; content omitted.", isError: false }, context.signal);
      alive(context); if (options.permissions().policy !== authority) return false; return true;
    },
  };
}
