// The tool-action pipeline (design: "Engine principles"), in this order for every call:
//
//   exclusion check → policy (hard floors → deny → allow/mode → reviewer → ask)
//   → PreToolUse hooks → snapshot/journal → sandboxed execution (with timeout)
//   → redaction → PostToolUse hooks → result to model
//
// `TurnEngine` runs the steps; this file holds the seams later tasks fill in. A step that denies
// stops the ones after it: an excluded or denied call is saved as `denied` without reaching the
// hooks, a PreToolUse denial keeps the call from the checkpoint and from running, and a failed
// checkpoint keeps every later call of the step from running.
//
// PreToolUse runs for each call right before it runs (after the tool gate admits it), so a hook
// sees the files as the step's earlier calls left them. The checkpoint follows the first
// PreToolUse that lets an edit through.
//
// - Exclusion (R38) is `@mermaide/policy`'s Exclusion service (task 4.8), passed in by the Core.
//   It also refuses excluded #File and #Folder references when a turn is submitted.
// - PreToolUse and PostToolUse, and the turn's other hook triggers (UserPromptSubmit, Stop,
//   PreCompact, agent-action reminders), are the hooks engine (`@mermaide/hooks`, task 4.5).
// - Snapshot and journal is `TurnCheckpoints.beforeEdit` (review/changes.ts, task 3.5).
// - Sandboxed execution is the tool's own `run`: the shell starts its process through
//   `Sandbox.wrap` (@mermaide/tools), with its timeout from the tool runtime.
// - Redaction is `OutputRedactor`, applied once, to every result, with the file it came from.
import type { SessionId, TurnId } from "@mermaide/protocol";
import type { ToolAction } from "./tools.ts";

export type ExclusionVerdict = { readonly excluded: false } | { readonly excluded: true; readonly reason: string };

/**
 * The pipeline's first step (R38): whether an action touches an excluded file. A match is a hard
 * deny with the reason ("excluded by .mermaideignore"), before the permission check.
 */
export interface ExclusionCheck {
  check(action: ToolAction): ExclusionVerdict;
}

/** Nothing is excluded (tests, and engines built without the Exclusion service). */
export const noExclusions: ExclusionCheck = { check: () => ({ excluded: false }) };

// ── The recursion guard (R5.6; design: "Recursion guard") ─────────────────────────

/** How many hooks deep a chain of hook-caused actions may go. */
export const MAX_HOOK_DEPTH = 3;

/**
 * Which hooks caused an action. An action the user or the model started on its own has no
 * cause; one that follows a hook's output (a reminder, feedback, a blocked result the model
 * reacts to) carries that hook's id and one more level of depth. A hook never fires on an event
 * whose cause already includes it, and nothing fires at `MAX_HOOK_DEPTH`.
 */
export interface HookCause {
  /** The hook ids in the chain, sorted. */
  readonly hooks: readonly string[];
  readonly depth: number;
}

export const NO_HOOK_CAUSE: HookCause = { hooks: [], depth: 0 };

/** Whether a hook may fire on an event with this cause. */
export const canFire = (cause: HookCause, hookId: string): boolean => cause.depth < MAX_HOOK_DEPTH && !cause.hooks.includes(hookId);

/** The cause of what these hooks' output leads to. No hooks: the cause stays as it was. */
export function causedBy(cause: HookCause, hookIds: readonly string[]): HookCause {
  if (hookIds.length === 0) return cause;
  return { hooks: [...new Set([...cause.hooks, ...hookIds])].sort(), depth: cause.depth + 1 };
}

/** Actions that follow several injections at once: every hook of each, at the deepest depth. */
export function mergeCauses(causes: readonly HookCause[]): HookCause {
  if (causes.length === 0) return NO_HOOK_CAUSE;
  return { hooks: [...new Set(causes.flatMap((cause) => cause.hooks))].sort(), depth: Math.max(...causes.map((cause) => cause.depth)) };
}

/** Text from hooks that reaches the model (already redacted), with the cause of what it leads to. */
export interface HookInjection {
  readonly text: string;
  readonly cause: HookCause;
}

// ── The hook seams ─────────────────────────────────────────────────────────────────

export interface HookCall {
  readonly sessionId: SessionId;
  readonly turnId: TurnId;
  readonly toolCallId: string;
  readonly name: string;
  readonly args: unknown;
  /** The hooks that caused the model step that made this call. */
  readonly cause: HookCause;
}

export type PreToolUseVerdict =
  /** Run it. `context` (a hook's stdout) goes to the model with the call's result. */
  | { readonly decision: "allow"; readonly context?: HookInjection }
  /** Don't run it; the reason is the call's result. */
  | { readonly decision: "deny"; readonly reason: string; readonly cause?: HookCause }
  /** Ask the user with a permission card (no "Always allow"): the hook's `permissionDecision: "ask"`. */
  | { readonly decision: "ask"; readonly reason: string; readonly hook: string };

export interface PostToolUseResult {
  /** Text the model gets after the tool's result (a hook's stderr on exit 2), or null. */
  readonly feedback: string | null;
  /** The hooks the feedback came from. */
  readonly cause?: HookCause;
}

export type PromptVerdict =
  | { readonly decision: "continue"; readonly context?: HookInjection }
  /** A UserPromptSubmit hook blocked the prompt: the model gets the reason instead of the prompt. */
  | { readonly decision: "block"; readonly reason: string; readonly cause: HookCause };

export type StopVerdict =
  | { readonly decision: "stop" }
  /** A Stop hook blocked the end of the turn (exit 2): the model gets the reason and goes on. */
  | { readonly decision: "continue"; readonly reason: string; readonly cause: HookCause };

/** The engine's hook steps (R5, task 4.5). A hook that fails to run is the hooks engine's to report; these never throw. */
export interface ToolHooks {
  /** After the policy allowed the call, right before its checkpoint and before it runs. A denial's reason goes to the model. */
  preToolUse(call: HookCall, signal: AbortSignal): Promise<PreToolUseVerdict>;
  /** After the result is redacted, before it's saved. Sees only the redacted output. */
  postToolUse(call: HookCall & { readonly output: string; readonly isError: boolean }, signal: AbortSignal): Promise<PostToolUseResult>;
  /** True when a new draft has to enter ordinary prompt admission before any inference. */
  requiresPromptAdmission?(sessionId: SessionId): boolean;
  /** Before a turn's prompt first goes to the model. */
  userPromptSubmit?(input: { readonly sessionId: SessionId; readonly turnId: TurnId; readonly prompt: string }, signal: AbortSignal): Promise<PromptVerdict>;
  /** When the model gave its final answer, before the turn completes (or waits for review). */
  stop?(input: { readonly sessionId: SessionId; readonly turnId: TurnId; readonly cause: HookCause }, signal: AbortSignal): Promise<StopVerdict>;
  /** Before the engine compacts the session's history (6.5). Never blocks compaction. */
  preCompact?(input: { readonly sessionId: SessionId; readonly turnId: TurnId }, signal: AbortSignal): Promise<void>;
  /** Agent-action prompts (and SessionStart output) waiting for the session's next model call; each is handed out once. */
  reminders?(sessionId: SessionId, signal: AbortSignal): Promise<readonly HookInjection[]>;
  /**
   * Files a completed tool call changed (workspace-relative), with the call's cause. The IDE's
   * file events for them then carry the call's session and hook chain (R5.6). Never throws.
   */
  filesEdited?(input: { readonly sessionId: SessionId; readonly turnId: TurnId; readonly files: readonly string[]; readonly cause: HookCause }): void;
}

/** No hooks until the hooks engine is wired in. */
export const noHooks: ToolHooks = {
  preToolUse: () => Promise.resolve({ decision: "allow" }),
  postToolUse: () => Promise.resolve({ feedback: null }),
};

/** A call's result text when a PreToolUse hook blocked it. */
export const hookDeniedOutput = (reason: string): string => `Blocked by a PreToolUse hook: ${reason}`;
/** A call's result text when the exclusion step denied it. */
export const excludedOutput = (reason: string): string => `Denied: ${reason}.`;
/** What the model gets in place of a prompt a UserPromptSubmit hook blocked. */
export const hookBlockedPrompt = (reason: string): string =>
  `The user's message was blocked by a UserPromptSubmit hook, so it isn't shown here. Tell the user it was blocked and why. The hook said:\n${reason}`;
/** What the model gets when a Stop hook blocked the end of the turn. */
export const hookBlockedStop = (reason: string): string => `A Stop hook kept the turn from ending. Address this, then answer again:\n${reason}`;
/** A reminder from a hook, as the model reads it. */
export const hookReminder = (text: string): string => `<system-reminder>\n${text}\n</system-reminder>`;
