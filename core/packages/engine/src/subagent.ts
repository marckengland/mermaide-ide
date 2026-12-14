// The `task` tool (R9.2; design: "Subagents", best-of A9 after Kilo's `task` tool): the agent
// hands a self-contained piece of work to a subagent. Each call starts a child session with its
// own history (only the task's prompt), linked to the parent session and the call
// (`Session.parent`). The child's turn runs through the same pipeline as any turn: its own
// policy checks, attention cards, and checkpoint. Only its final message comes back to the
// parent, with the files it changed, so the parent turn's review covers them.
//
// Rules:
// - A read-only agent (plan, context-gatherer) can only start read-only subagents: a call's
//   effect is its subagent's (`effectFor`), so the engine's agent check denies a plan agent's
//   call for an editing one, and the child's own tool list is read-only too.
// - Depth 1: a subagent can't start subagents (Kilo's depth limit).
// - Children run in autopilot: their changes are reviewed in the parent's turn.
// - A child session is found again by its call id, so a read-only call re-run after a restart
//   waits for the same child instead of starting another.
// - Aborting the parent's turn aborts the child's.
//
// Reviewed custom agents use the same pipeline. Restricted parents pass their category
// filter and approval/deny constraints to children, including built-in read-only children.
import type { Result, SessionId, SessionParent, ToolEffect, Turn, TurnId } from "@mermaide/protocol";
import { z } from "zod";
import { BUILTIN_AGENTS, type AgentDefinition, type AgentRegistry } from "./agents.ts";
import type { LayerInput } from "@mermaide/policy";
import type { EngineError } from "./errors.ts";
import type { Tool, ToolOutput } from "./turn/tools.ts";

export const TASK_TOOL_NAME = "task";
/** Built-in delegation targets; admitted custom agents are discovered from the registry. */
export const SUBAGENTS: readonly string[] = ["general", "context-gatherer", "plan", "editor", "review", "security-verifier"];
const DEFAULT_SUBAGENT = "general";

/** What the task tool needs from the engine. `Engine` implements it. */
export interface SubagentHost {
  readonly agents: AgentRegistry;
  /** The session's parent, when it's a subagent's. */
  parentOf(sessionId: SessionId): SessionParent | null;
  /** The child session and turn for a call: the ones it already started, or new ones. */
  start(input: { readonly parent: SessionParent; readonly agent: string; readonly title: string; readonly prompt: string; readonly model: string | null; readonly inheritedToolTags?: readonly string[]; readonly inheritedPermissions?: readonly LayerInput[] }): Result<{ readonly sessionId: SessionId; readonly turnId: TurnId }, EngineError>;
  /** Resolves once the turn has ended (completed, failed, or interrupted). */
  whenEnded(turnId: TurnId, signal: AbortSignal): Promise<Turn | undefined>;
  abort(turnId: TurnId): void;
  /** The turn's last assistant text. */
  finalText(turnId: TurnId): string;
  editedFiles(turnId: TurnId): readonly string[];
  delegationResult?(callId: string): ToolOutput | undefined;
  acceptDelegationReturn?(callId: string, turnId: TurnId, result: ToolOutput): ToolOutput;
}

const TaskArgs = z
  .object({
    description: z.string().trim().min(1).max(200),
    prompt: z.string().trim().min(1).max(100_000),
    agent: z.string().trim().min(1).max(64).default(DEFAULT_SUBAGENT),
  })
  .strict();

export function taskTool(host: () => SubagentHost): Tool {
  const agentFor = (args: unknown): AgentDefinition | undefined => {
    const parsed = TaskArgs.safeParse(args ?? {});
    if (!parsed.success) return undefined;
    const agent = host().agents.get(parsed.data.agent);
    return agent && (SUBAGENTS.includes(agent.name) || !BUILTIN_AGENTS.includes(agent)) ? agent : undefined;
  };
  return {
    name: TASK_TOOL_NAME,
    description:
      `Hand a self-contained task to an admitted built-in or custom subagent, which works in its own session with its own context and returns only its final report. Built-ins: ${SUBAGENTS.join(", ")}. ` +
      "Use context-gatherer to explore without changing anything, general for work that edits files or runs commands. Give it everything it needs in the prompt: it doesn't see this conversation.",
    inputSchema: {
      type: "object",
      properties: {
        description: { type: "string", description: "The task in a few words (the subagent session's title)." },
        prompt: { type: "string", description: "The full task for the subagent." },
        agent: { type: "string", description: `Which agent (default ${DEFAULT_SUBAGENT}).` },
      },
      required: ["description", "prompt"],
      additionalProperties: false,
    },
    effect: "side-effect",
    // A read-only subagent's call is read-only: plan agents may make it, it takes no checkpoint,
    // and it may run again after a restart. An editing one is a side effect.
    effectFor: (args): ToolEffect => (agentFor(args)?.tools === "read-only" ? "read-only" : "side-effect"),
    timeoutMs: 60 * 60_000,
    // The subagent's own calls go through the pipeline one by one.
    permissions: () => [],
    async run(args, context) {
      const parsed = TaskArgs.safeParse(args ?? {});
      if (!parsed.success) return { output: `The task tool needs {"description": "…", "prompt": "…"}: ${parsed.error.issues.map((issue) => `${issue.path.join(".") || "args"} ${issue.message}`).join("; ")}`, isError: true };
      const subagents = host();
      const cached = subagents.delegationResult?.(context.callId);
      if (cached) return cached;
      const agent = agentFor(args);
      if (!agent) return { output: `There's no subagent named ${parsed.data.agent}. Use one of: ${SUBAGENTS.join(", ")}.`, isError: true };
      if (subagents.parentOf(context.sessionId) !== null) return { output: "A subagent can't start subagents. Do the work yourself.", isError: true };
      const parentAgent = context.agentDefinition ?? (context.agent === undefined ? undefined : subagents.agents.get(context.agent));
      if (parentAgent?.toolTags !== undefined) {
        const childTags = agent.toolTags ?? (agent.tools === "read-only" ? ["read"] : undefined);
        const broader = !childTags || childTags.some(tag => {
          if (!parentAgent.toolTags!.includes(tag)) return true;
          if (!tag.startsWith("mcp:")) return false;
          const logical = tag.slice(4), parentServer = parentAgent.inlineServers?.[logical] ?? logical, childServer = agent.inlineServers?.[logical] ?? logical;
          return parentServer !== childServer || ((parentAgent.inlineServers?.[logical] !== undefined || agent.inlineServers?.[logical] !== undefined) && (parentAgent.name !== agent.name || parentAgent.identity !== agent.identity));
        });
        if (broader) return { output: "A restricted custom agent cannot delegate broader capabilities or another agent\'s private MCP tools.", isError: true };
      }
      if (parentAgent?.tools === "read-only" && agent.tools !== "read-only" && !parentAgent.delegates?.includes(agent.name)) return { output: `The ${parentAgent.name} agent can only start read-only subagents, so ${agent.name} didn't start.`, isError: true };

      const started = subagents.start({ parent: { sessionId: context.sessionId, toolCallId: context.callId }, agent: agent.name, title: parsed.data.description, prompt: parsed.data.prompt, model: context.model ?? null, ...(parentAgent?.permissionLayers ? { inheritedPermissions: parentAgent.permissionLayers } : {}), ...(parentAgent?.toolTags ? { inheritedToolTags: parentAgent.toolTags } : {}) });
      if (!started.ok) return { output: `The subagent didn't start: ${started.error.message}`, isError: true };
      const { sessionId, turnId } = started.value;
      const onAbort = () => {
        const reason = context.signal.reason as { by?: string } | undefined;
        if (reason?.by !== "shutdown" && reason?.by !== "store") subagents.abort(turnId);
      };
      context.signal.addEventListener("abort", onAbort, { once: true });
      let ended: Turn | undefined;
      try {
        ended = await subagents.whenEnded(turnId, context.signal);
      } finally {
        context.signal.removeEventListener("abort", onAbort);
      }
      const editedFiles = subagents.editedFiles(turnId);
      const footer = `(subagent ${agent.name}, session ${sessionId})`;
      const edited = editedFiles.length > 0 ? { editedFiles } : {};
      if (!ended) return { output: `The subagent was stopped. ${footer}`, isError: true, ...edited };
      const accept = (result: ToolOutput) => subagents.acceptDelegationReturn?.(context.callId,turnId,result) ?? result;
      const text = subagents.finalText(turnId).trim();
      if (ended.state === "completed") return accept({ output: `${text === "" ? "The subagent finished without a report." : text}\n\n${footer}`, ...edited });
      return accept({ output: `The subagent's turn ${ended.state === "failed" ? `failed: ${ended.error ?? "unknown error"}` : "was interrupted"}.${text === "" ? "" : `\n\nIts last message:\n${text}`}\n\n${footer}`, isError: true, ...edited });
    },
  };
}
