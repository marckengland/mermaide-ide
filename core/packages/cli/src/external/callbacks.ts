import { constants, closeSync, fstatSync, lstatSync, openSync, readSync, realpathSync } from "node:fs";
import { z } from "zod";
import type { ModelRequest, Tool } from "@mermaide/engine";
import { Workspace, type ProcessManager } from "@mermaide/tools";
import type { ExternalOperation } from "./model.ts";
const Path = z.string().min(1).max(4096).refine(value => !value.includes("\0"));
const quote = (text: string) => `'${text.replaceAll("'", "'\\''")}'`;
export function externalCallbacks(options: { workspace: string; tools: readonly Tool[]; processes: Pick<ProcessManager, "start" | "output" | "stop">; admitted(path: string): boolean; rememberRead?(session: string, path: string, content: string): void }) {
  const workspace = new Workspace(options.workspace), terminals = new Map<string, Map<string, number>>();
  const tool = (name: string) => { const found = options.tools.find(value => value.name === name); if (!found) throw new Error("Required Core tool is unavailable."); return found; };
  const inside = (file: string, allowRoot = false) => { const path = workspace.resolve(Path.parse(file)); if (!workspace.contains(path, { allowRoot })) throw new Error("External callback path must be inside its workspace."); return path; };
  const outputJson = (output: { output: string }) => JSON.parse(output.output) as unknown;
  return (method: string, params: Readonly<Record<string, unknown>>, request: ModelRequest): ExternalOperation => {
    if (method === "fs/read_text_file") {
      const args = z.object({ path: Path, line: z.number().int().positive().optional(), limit: z.number().int().positive().max(10_000).optional() }).parse(params), file = inside(args.path);
      const read: Tool = { name: "read", description: "Read an ACP text file", effect: "read-only", timeoutMs: 10_000, inputSchema: {}, permissions: () => [{ kind: "read", target: file }], run: async () => {
        if (!options.admitted(file) || realpathSync.native(file) !== file) throw new Error("External file is excluded, denied, or aliased.");
        const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        try {
          const info = fstatSync(fd); if (!info.isFile() || info.nlink !== 1 || info.size > 32_768) throw new Error("ACP text reads require a bounded regular file.");
          const bytes = Buffer.alloc(info.size + 1), count = readSync(fd, bytes, 0, bytes.length, 0), after = fstatSync(fd), current = lstatSync(file);
          if (count !== info.size || info.ino !== after.ino || info.size !== after.size || info.mtimeMs !== after.mtimeMs || after.ino !== current.ino || after.dev !== current.dev || !options.admitted(file)) throw new Error("ACP file changed while reading.");
          let content = bytes.subarray(0, count).toString("utf8"); if (content.includes("\0")) throw new Error("ACP text reads cannot return binary files.");
          options.rememberRead?.(request.sessionId, file, content);
          if (args.line || args.limit) content = content.split("\n").slice((args.line ?? 1) - 1, args.limit ? (args.line ?? 1) - 1 + args.limit : undefined).join("\n");
          return { output: JSON.stringify({ content }), sourcePath: workspace.display(file) };
        } finally { closeSync(fd); }
      } };
      return { tool: read, args: { path: file, ...(args.line ? { offset: args.line } : {}), ...(args.limit ? { limit: args.limit } : {}) }, response: outputJson };
    }
    if (method === "fs/write_text_file") { const args = z.object({ path: Path, content: z.string().max(1_048_576) }).parse(params); inside(args.path); return { tool: tool("write"), args, response: () => ({}) }; }
    if (method === "terminal/create") {
      const args = z.object({ command: z.string().min(1).max(4096), args: z.array(z.string().max(32_768)).max(100).optional(), cwd: Path.nullish(), env: z.array(z.unknown()).max(0).optional(), outputByteLimit: z.number().int().positive().max(65_536).optional() }).parse(params);
      const command = [args.command, ...(args.args ?? [])].map(quote).join(" "), cwd = args.cwd ? inside(args.cwd, true) : options.workspace;
      const create: Tool = { name: "process_start", description: "Start an ACP terminal in Core's sandbox", effect: "side-effect", usesProcess: true, timeoutMs: 30_000, inputSchema: {}, permissions: () => [{ kind: "shell", target: command, cwd }], run: async (_args, context) => {
        const process = await options.processes.start({ sessionId: context.sessionId, command, cwd }, context.signal);
        const owned = terminals.get(request.turnId) ?? new Map<string, number>(); owned.set(process.id, args.outputByteLimit ?? 65_536); terminals.set(request.turnId, owned);
        return { output: JSON.stringify({ terminalId: process.id }) };
      } };
      return { tool: create, args: { command, cwd }, response: outputJson };
    }
    if (method.startsWith("terminal/")) {
      const { terminalId } = z.object({ terminalId: z.string().min(1).max(100) }).parse(params);
      if (!terminals.get(request.turnId)?.has(terminalId)) throw new Error("Terminal does not belong to this external turn.");
      const terminal: Tool = { name: method === "terminal/output" || method === "terminal/wait_for_exit" ? "process_output" : "process_stop", description: "Read or stop the owning ACP terminal", effect: method === "terminal/output" || method === "terminal/wait_for_exit" ? "read-only" : "side-effect", timeoutMs: 300_000, inputSchema: {}, permissions: () => [], run: async (_args, context) => {
        if (method === "terminal/kill" || method === "terminal/release") { await options.processes.stop(terminalId, context.sessionId); if (method === "terminal/release") terminals.get(request.turnId)?.delete(terminalId); return { output: "{}" }; }
        if (method !== "terminal/output" && method !== "terminal/wait_for_exit") throw new Error("Unsupported terminal operation.");
        let output = options.processes.output(terminalId, context.sessionId);
        while (method === "terminal/wait_for_exit" && output.process.state === "running") { context.signal.throwIfAborted(); await new Promise(resolve => setTimeout(resolve, 50)); output = options.processes.output(terminalId, context.sessionId); }
        const bound = terminals.get(request.turnId)!.get(terminalId)!, bytes = Buffer.from(output.output, "utf8");
        let text = bytes.subarray(Math.max(0, bytes.length - bound)).toString("utf8");
        while (Buffer.byteLength(text, "utf8") > bound) text = text.slice(1);
        const status = output.process.state === "running" ? {} : { exitStatus: { exitCode: output.process.exitCode, ...(output.process.signal ? { signal: String(output.process.signal) } : {}) } };
        return { output: JSON.stringify(method === "terminal/output" ? { output: text, truncated: output.truncated || bytes.length > bound, ...status } : { exitCode: output.process.exitCode, ...(output.process.signal ? { signal: String(output.process.signal) } : {}) }) };
      } };
      return { tool: terminal, args: { id: terminalId }, response: outputJson };
    }
    if (method === "session/request_permission") {
      const args = z.object({ options: z.array(z.object({ optionId: z.string().max(100), kind: z.enum(["allow_once", "allow_always", "reject_once", "reject_always"]), name: z.string().max(1000) })).max(20), toolCall: z.unknown() }).parse(params);
      const allow = args.options.find(option => option.kind === "allow_once");
      if (!allow) throw new Error("External agent offered no one-time permission option.");
      const permission: Tool = { name: "acp_permission", description: "External agent requests one-time permission", effect: "side-effect", timeoutMs: 1000, inputSchema: {}, run: async () => ({ output: "One external permission request approved; subsequent callbacks remain gated." }) };
      return { tool: permission, args: { toolCall: args.toolCall }, denied: () => ({ outcome: { outcome: "cancelled" } }), response: () => ({ outcome: { outcome: "selected", optionId: allow.optionId } }) };
    }
    throw new Error("Unsupported ACP client callback.");
  };
}
