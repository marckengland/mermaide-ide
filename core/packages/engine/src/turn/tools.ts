import type { AgentDefinition } from "../agents.ts";
import type { LayerInput } from "@mermaide/policy";
import type { UntrustedContextData } from "@mermaide/policy";
import type { PermissionRuleSuggestion, Result, SessionId, ToolEffect, TurnId } from "@mermaide/protocol";
import type { ToolSpec } from "./model.ts";

export interface ToolContext {
  readonly agentDefinition?: AgentDefinition;
  readonly sessionId: SessionId;
  readonly turnId: TurnId;
  /** Our tool-call id (`tc_…`). */
  readonly callId: string;
  /**
   * Stable across retries and restarts of the same call. Tools that talk to external
   * systems pass it on so the far side can drop duplicates.
   */
  readonly idempotencyKey: string;
  /** Aborted when the turn is aborted or the tool's timeout passes. */
  readonly signal: AbortSignal;
  /** Only the native shell gets a per-call checkpoint comparison inside its execution gate. */
  readonly shellReview?: {
    begin(): Promise<() => Promise<readonly string[]>>;
    block(): void;
  };
  /** The agent the turn runs as (the `task` tool keeps a read-only agent's subagents read-only). */
  readonly agent?: string;
  /** The model the turn asked for, or null for the default role (subagents inherit it). */
  readonly model?: string | null;
}

export interface ToolOutput {
  readonly output: string;
  readonly isError?: boolean;
  /** Workspace files this call changed. In supervised mode these send the turn to review. */
  readonly editedFiles?: readonly string[];
  /**
   * The file the output came from (workspace-relative), when it's one file's content: the
   * redaction step passes it on, so gitleaks rules scoped to paths apply (R10.5).
   */
  readonly sourcePath?: string;
}

export interface Tool extends ToolSpec {
  /** Exact transport server identity; tool-name strings can contain ambiguous dots. */
  readonly mcpServer?: string;
  /** Host-derived exact scope for a multiplexed MCP action. */
  mcpServerFor?(args: unknown): string | undefined;
  readonly ownerAgent?: string;
  readonly ownerIdentity?: string;
  /**
   * What calls do, at most. A tool whose effect depends on its arguments (the `task` tool starts a
   * read-only or an editing subagent) says so in `effectFor`; this is then its widest effect.
   */
  readonly effect: ToolEffect;
  /** A call's own effect, from its arguments. It's stored with the call and decides checkpoints, re-runs, and agent access. */
  effectFor?(args: unknown): ToolEffect;
  /** Whether the call may run alongside other parallel calls. Defaults to true for read-only tools. */
  readonly parallel?: boolean;
  /** Whether the call starts an OS process and so counts against the process cap. */
  readonly usesProcess?: boolean;
  /**
   * Its output is the user's own config, as trusted as the system prompt, so it isn't labeled
   * untrusted (R10.11). Only `steering_load`: it returns a steering file that could as well have
   * been included in the system prompt, `#[[file:]]` references resolved through the read policy.
   */
  readonly trustedOutput?: boolean;
  /** Per-tool timeout (R36.4). */
  readonly timeoutMs: number;
  /**
   * A tool the engine answers by asking the user instead of running it: `question` raises an
   * attention card and the user's answer becomes the result (R2.12). Its `run` is never called.
   */
  readonly asks?: "question";
  /**
   * What a call does, for the permission policy: the files it reads or writes, the command it
   * runs. Undefined when the arguments don't parse (the call fails on its own). A tool without
   * it is checked by its effect: read-only runs, anything else asks.
   */
  permissions?(args: unknown): readonly ToolAction[] | undefined;
  /** A multiplexed adapter cannot classify this operation; preserve the policy's unknown-action ask. */
  actionsUnknown?(args: unknown): boolean;
  /** Host-owned adapters expose the operation's native identity/input to existing hook matchers. */
  hookCall?(args: unknown): { readonly name: string; readonly args: unknown } | undefined;
  /** Private transport response, after redaction, hooks and durable settlement; separate from journal excerpts. */
  settled?(args: unknown, context: Omit<ToolContext, "signal">, result: ToolOutput & { readonly feedback?: string }): void;
  run(args: unknown, context: ToolContext): Promise<ToolOutput>;
}

/**
 * Tools that change while the Core runs (MCP servers connecting and going away, task 4.7). The
 * engine asks at each model call and tool step; return the same array while nothing changed.
 */
export interface ToolSource {
  tools(): readonly Tool[];
}

export type PolicyDecision = "allow" | "deny" | "ask";

/** One thing a tool call does, as the permission policy checks it (R10.1): a file read or write, a shell command, a host, an MCP tool (`server.tool`), or a folder outside the workspace. */
export interface ToolAction {
  readonly kind: PermissionRuleSuggestion["kind"];
  /** A path (relative to `cwd` or the workspace), a command line, a host, or `server.tool`. */
  readonly target: string;
  readonly cwd?: string;
}

/** A policy's decision with its reason, and the rules "Always allow" would save for an ask. */
export interface PolicyOutcome {
  readonly decision: PolicyDecision;
  /** Why, in English: sent to the model with a denial, and shown on the card with an ask. */
  readonly reason?: string;
  readonly alwaysAllow?: readonly PermissionRuleSuggestion[];
}

/** Decides whether a call may run. `@mermaide/policy` is the real one (`policyToolPolicy`); the default allows everything. */
export interface ToolPolicy {
  /** Stable authority revision for one call; return a new identity when rules change. */
  admissionIdentity?(): unknown;
  decide(call: {
    readonly agentLayers?: readonly LayerInput[] | undefined;
    readonly sessionId: SessionId;
    readonly name: string;
    readonly args: unknown;
    readonly effect: ToolEffect;
    readonly actions?: readonly ToolAction[] | undefined;
    /** The untrusted text the session has seen (labeled tool output), read on demand: shell commands that copy from it ask (R10.11). */
    readonly untrusted?: () => UntrustedContextData;
  }): PolicyDecision | PolicyOutcome;
  /** Save "Always allow" rules to the workspace's or the user's permissions.yaml. Without it, cards don't offer "Always allow". */
  remember?(input: { readonly scope: "workspace" | "user"; readonly rules: readonly PermissionRuleSuggestion[] }): Result<void, string>;
}

export const allowAll: ToolPolicy = { decide: () => "allow" };

/**
 * The pipeline's redaction step (R10.5): tool output goes through it before it's saved to
 * history or sent to a model. `@mermaide/policy`'s `Redactor` is the real one.
 */
export interface OutputRedactor {
  redact(text: string, options?: { readonly path?: string }): { readonly text: string };
}

export const outcomeOf = (decided: PolicyDecision | PolicyOutcome): PolicyOutcome => (typeof decided === "string" ? { decision: decided } : decided);

export const runsInParallel = (tool: Tool): boolean => tool.parallel ?? tool.effect === "read-only";

/** A call's own effect: from its arguments when the tool says, else the tool's. */
export const effectOf = (tool: Tool, args: unknown): ToolEffect => tool.effectFor?.(args) ?? tool.effect;

/** Read-only and idempotent calls are safe to run again after a crash. Side-effect calls are not. */
export const isSafeToRerun = (effect: ToolEffect): boolean => effect !== "side-effect";
