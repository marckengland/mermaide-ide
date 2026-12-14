import { CommandInvocation, CommandResult as CommandResultSchema, CreateSpecRequest, TurnId, err, ok, type BuiltinCommandName, type CatalogModelList, type CommandDefinition, type CommandOutput, type CommandResult, type CommandSelection, type ProjectSetup, type Result, type SessionId, type SpecActionResult } from "@mermaide/protocol";
import type { Engine } from "./engine.ts";
import type { EngineError } from "./errors.ts";

type Action<T> = Result<T, EngineError>;
export interface CommandsPort {
  list(): readonly CommandDefinition[];
  execute(sessionId: SessionId | null, invocation: CommandInvocation): Promise<Action<CommandResult>>;
}
export interface BuiltinCommandsOptions {
  readonly custom?: CommandsPort;
  readonly engine: Pick<Engine, "createSession" | "getSession" | "updateSession" | "listAgents" | "getPromptContext" | "exportSession" | "turns" | "changes">;
  readonly createSpec: (request: CreateSpecRequest, selection: CommandSelection) => Action<SpecActionResult> | Promise<Action<SpecActionResult>>;
  readonly setup: (selection: CommandSelection) => Promise<Action<ProjectSetup>>;
  readonly models: () => Promise<Action<ReturnType<typeof CatalogModelList.parse>>>;
  readonly usage: (sessionId: SessionId | null) => Promise<Action<CommandOutput>>;
  readonly mcp: () => Promise<Action<CommandOutput>>;
  readonly compact: (sessionId: SessionId) => Promise<Action<CommandOutput>>;
  readonly goal: (sessionId: SessionId, objective: string) => Promise<Action<CommandOutput>>;
  readonly review: (sessionId: SessionId, instructions: string, selection: CommandSelection) => Promise<Action<CommandResult>>;
}
const output = (text: string, format: CommandOutput["format"] = "text"): Action<CommandOutput> => ok({ kind: "output", text, format });
const definition = (name: BuiltinCommandName, description: string, usage: string, requiresSession = false): CommandDefinition => ({ name, description, source: "builtin", usage, requiresSession });
const BUILTINS: readonly CommandDefinition[] = [
  definition("spec", "Start a requirements-first spec workflow.", "/spec <name> <request>"),
  definition("plan", "Start the Plan workflow.", "/plan <name> <request>"),
  definition("bugfix", "Start the Bug Fix workflow.", "/bugfix <name> <bug description>"),
  definition("compact", "Compact this conversation while preserving protected task state.", "/compact", true),
  definition("rewind", "List checkpoints or restore this session to a selected checkpoint.", "/rewind [turn-id]", true),
  definition("new", "Start a new session.", "/new [title]"),
  definition("model", "List models or switch this session's model.", "/model [provider/model]"),
  definition("agent", "List agents or switch this session's agent.", "/agent [name]"),
  definition("goal", "Set a goal and continue until it is verified, stopped, or budget limited.", "/goal <objective>", true),
  definition("context", "Show this conversation's context-window usage.", "/context", true),
  definition("usage", "Show recorded token usage and spend.", "/usage"),
  definition("init", "Study the project and draft steering documents for review.", "/init"),
  definition("review", "Review this session’s changes in a separate read-only session.", "/review [instructions]", true),
  definition("mcp", "Show MCP server status.", "/mcp"),
  definition("export", "Export this session as Markdown or JSON.", "/export [markdown|json]", true),
];

/** One authoritative dispatcher. Both clients call this through the authenticated command routes. */
export function createBuiltinCommands(options: BuiltinCommandsOptions): CommandsPort {
  const cached = new Map<string, { fingerprint: string; promise: Promise<Action<CommandResult>>; settled: boolean }>();
  const list = () => [...BUILTINS.map((entry) => ({ ...entry })), ...(options.custom?.list().filter(entry => !BUILTINS.some(builtin => builtin.name === entry.name)) ?? [])];
  const dispatch = async (sessionId: SessionId | null, request: ReturnType<typeof CommandInvocation.parse>): Promise<Action<CommandResult>> => {
    const command = BUILTINS.find((entry) => entry.name === request.command);
    if (!command) return options.custom?.list().some(entry => entry.name === request.command) ? options.custom.execute(sessionId, request) : err({ kind: "invalid_input", message: `No reviewed command named /${request.command}.` });
    let current;
    if (sessionId !== null) { const found = options.engine.getSession(sessionId); if (!found.ok) return found; current = found.value; }
    if (command.requiresSession && sessionId === null) return err({ kind: "invalid_input", message: `/${request.command} requires an active session.` });
    const selection: CommandSelection = { ...(current ? { agent: current.agent, model: current.model, effort: current.effort, mode: current.mode } : {}), ...request.selection };
    const args = request.arguments.trim(), usage = () => output(command.usage);
    switch (command.name) {
      case "spec": case "plan": case "bugfix": {
        const match = /^(\S+)\s+([\s\S]+)$/.exec(args); if (!match) return usage();
        const input = CreateSpecRequest.safeParse({ name: match[1], prompt: match[2], workflow: command.name === "spec" ? "requirements-first" : command.name, ...(selection.model === undefined ? {} : { model: selection.model }), ...(selection.effort === undefined ? {} : { effort: selection.effort }) });
        if (!input.success) return err({ kind: "invalid_input", message: `${command.usage}\n${input.error.message}` });
        const created = await options.createSpec(input.data, selection); if (!created.ok) return created;
        if (!created.value.session || !created.value.turn) return err({ kind: "storage", message: "The workflow did not return its started session and turn." });
        return ok({ kind: "session", session: created.value.session, turn: created.value.turn });
      }
      case "new": { const created = options.engine.createSession({ ...selection, ...(args ? { title: args } : {}) }); return created.ok ? ok({ kind: "session", session: created.value, turn: null }) : created; }
      case "init": { const setup = await options.setup(selection); return setup.ok ? ok({ kind: "session", session: setup.value.session, turn: setup.value.turn }) : setup; }
      case "model": {
        if (!args) { const models = await options.models(); return models.ok ? output(models.value.models.map((model) => `${model.id} — ${model.displayName ?? model.id}`).join("\n") || "No models are configured.") : models; }
        if (sessionId === null) return err({ kind: "invalid_input", message: "/model <id> requires an active session." });
        const changed = options.engine.updateSession(sessionId, { model: args }); return changed.ok ? ok({ kind: "session", session: changed.value, turn: null }) : changed;
      }
      case "agent": {
        if (!args) return output(options.engine.listAgents().map((agent) => `${agent.name} — ${agent.description}`).join("\n"));
        if (sessionId === null) return err({ kind: "invalid_input", message: "/agent <name> requires an active session." });
        const changed = options.engine.updateSession(sessionId, { agent: args }); return changed.ok ? ok({ kind: "session", session: changed.value, turn: null }) : changed;
      }
      case "context": { const context = options.engine.getPromptContext(sessionId!); return context.ok ? output(JSON.stringify(context.value, null, 2), "json") : context; }
      case "usage": return options.usage(sessionId);
      case "mcp": return options.mcp();
      case "compact": return args ? usage() : options.compact(sessionId!);
      case "goal": return args ? options.goal(sessionId!, args) : usage();
      case "review": return options.review(sessionId!, args, selection);
      case "rewind": {
        const changes = options.engine.changes; if (!changes) return err({ kind: "unavailable", message: "This Core has no checkpoint store." });
        if (!args) { const checkpoints = await changes.listChanges(sessionId!); return checkpoints.ok ? output(JSON.stringify(checkpoints.value, null, 2), "json") : checkpoints; }
        const turnId = TurnId.safeParse(args); if (!turnId.success) return usage();
        const restored = await changes.revert(sessionId!, { turnId: turnId.data }); return restored.ok ? ok({ kind: "session", session: restored.value, turn: null }) : restored;
      }
      case "export": { if (args && args !== "markdown" && args !== "json") return usage(); const exported = options.engine.exportSession(sessionId!, { format: args || "markdown" }); return exported.ok ? ok({ kind: "export", export: exported.value }) : exported; }
      default: return err({ kind: "invalid_input", message: `No built-in command named /${request.command}.` });
    }
  };
  return { list, async execute(sessionId, invocation) {
    const parsed = CommandInvocation.safeParse(invocation); if (!parsed.success) return err({ kind: "invalid_input", message: parsed.error.message });
    const request = parsed.data, key = request.operationKey ? `${sessionId ?? "draft"}:${request.operationKey}` : null, fingerprint = JSON.stringify(request);
    if (key) { const prior = cached.get(key); if (prior) return prior.fingerprint === fingerprint ? prior.promise : err({ kind: "conflict", message: "This command operation key was already used with different input." }); }
    if (cached.size >= 256) for (const [id, entry] of cached) { if (entry.settled) cached.delete(id); if (cached.size < 256) break; }
    if (key && cached.size >= 256) return err({ kind: "busy", message: "Too many commands are pending." });
    const promise = Promise.resolve().then(() => dispatch(sessionId, request)).then((result): Action<CommandResult> => { if (!result.ok) return result; const valid = CommandResultSchema.safeParse(result.value); return valid.success ? ok(valid.data) : err({ kind: "storage", message: "The command returned an invalid result." }); }).catch((error: unknown): Action<CommandResult> => err({ kind: "unavailable", message: error instanceof Error ? error.message : "The command failed." }));
    if (key) { const entry = { fingerprint, promise, settled: false }; cached.set(key, entry); void promise.finally(() => { entry.settled = true; }); }
    return promise;
  } };
}
