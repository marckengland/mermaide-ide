// Where each trigger comes from (design: "Hooks: Where each trigger comes from"), wired to the
// hooks engine:
//
// - PreToolUse, PostToolUse: the engine's tool-action pipeline (`ToolHooks`), right before each
//   call runs and after its result is redacted. A PreToolUse `permissionDecision: "ask"` becomes
//   the pipeline's permission card (no "Always allow").
// - UserPromptSubmit, Stop, PreCompact: the turn engine, before the prompt first reaches the
//   model, when the model gave its final answer, and before compaction (task 6.5).
// - SessionStart: the engine's `session.created` event (`attach`).
// - PostFileCreate, PostFileSave, PostFileDelete: the IDE's file events, sent to
//   `POST /mermaide/v1/hooks/events` (`acceptFileEvents`). The IDE sees the agent's edits on
//   disk too; the engine reports each call's edited files (`filesEdited`), so their events carry
//   the call's session and hook chain, and events while a command hook runs carry that hook's.
// - PreTaskExec, PostTaskExec: the spec engine (task 5.x) calls `SpecTaskHooks`.
//
// Agent actions, and what hooks outside a tool call have for the model (SessionStart's stdout,
// a file hook's exit-2 stderr), wait as reminders for the session's next model call; an event
// without a session hands them to the next model call of any session. A hook ask outside a tool
// call (UserPromptSubmit, PreTaskExec) raises a `hook` attention card and waits for the answer.
import { randomUUID } from "node:crypto";
import { SessionId, TurnId, type Attention, type AttentionId, type Result } from "@mermaide/protocol";
import path from "node:path";
import { canFire, causedBy, mergeCauses, NO_HOOK_CAUSE, type EngineError, type HookCall, type HookCause, type HookInjection, type PostToolUseResult, type PreToolUseVerdict, type PromptVerdict, type RaiseAttention, type StopVerdict, type ToolHooks } from "@mermaide/engine";
import type { HookTrigger } from "./definitions.ts";
import type { HookAsk, HookEngine, HookEvent, HookOutcome } from "./engine.ts";

/** At most this many reminders wait per session (and for "any session"); the oldest go first. */
const MAX_PENDING_REMINDERS = 20;

export type FileTrigger = Extract<HookTrigger, "PostFileCreate" | "PostFileSave" | "PostFileDelete">;

/** One event the IDE sends to `POST /mermaide/v1/hooks/events`. */
export interface FileHookEvent {
  readonly trigger: FileTrigger;
  /** Absolute, or relative to the workspace. */
  readonly path: string;
}

export interface FiredSummary {
  readonly fired: readonly string[];
  readonly suppressed: readonly string[];
}

/** A spec task, as the spec engine (task 5.x) describes it on stdin (`task`). */
export interface SpecTaskRef {
  readonly spec: string;
  readonly id: string;
  readonly title?: string;
  readonly requirements?: readonly string[];
}

export type TaskVerdict = { readonly decision: "run" } | { readonly decision: "block"; readonly reason: string; readonly cause: HookCause };

/** The spec engine's hook seam (task 5.x): it calls these before and after it executes a task. */
export interface SpecTaskHooks {
  taskStarting(input: { readonly sessionId: string; readonly turnId?: string | null; readonly task: SpecTaskRef; readonly cause?: HookCause }, signal?: AbortSignal): Promise<TaskVerdict>;
  taskFinished(input: { readonly sessionId: string; readonly task: SpecTaskRef & { readonly outcome: "done" | "failed" }; readonly cause?: HookCause }, signal?: AbortSignal): Promise<FiredSummary>;
}

/** The turn engine's attention cards, for hook asks outside a tool call. */
export interface HookAttention {
  raiseAttention(input: RaiseAttention): Result<Attention, EngineError>;
  whenResolved(id: AttentionId, signal?: AbortSignal): Promise<Attention | undefined>;
}

export interface HookServiceOptions {
  /** Isolated review workers must not trigger configured command hooks. */
  readonly ignoreSession?: (sessionId: string) => boolean;
  readonly engine: HookEngine;
  /** Unavailable hook configuration or an external submit hook requires ordinary admission. */
  readonly draftNeedsAdmission?: () => boolean;
  readonly external?: (event:HookEvent,signal?:AbortSignal)=>Promise<{readonly context:readonly string[];readonly denied: string|null}>;
  /** The workspace, for resolving file paths. */
  readonly workspace: string;
  readonly attention?: HookAttention;
  readonly log?: (message: string, data: Readonly<Record<string, unknown>>) => void;
  /** Milliseconds since the epoch (tests). */
  readonly clock?: () => number;
}

/**
 * How long after the agent edited a file (or a command hook finished) an IDE file event is taken
 * as its echo: the event then carries that edit's session and hook chain (R5.6).
 */
export const FILE_EVENT_ATTRIBUTION_MS = 10_000;

/** Who probably caused a file event the IDE reports: an agent edit of that path, or a command hook still running (any path). */
interface Attribution {
  readonly path: string | null;
  readonly sessionId: string | null;
  readonly cause: HookCause;
  /** Until when it applies; Infinity while the hook still runs. */
  until: number;
}

const join = (texts: readonly string[]): string => texts.join("\n\n");

export class HookService implements ToolHooks, SpecTaskHooks {
  #gitActive = false;
  readonly #engine: HookEngine;
  readonly #options: HookServiceOptions;
  readonly #pending = new Map<string, HookInjection[]>();
  readonly #anySession: HookInjection[] = [];
  /** Hooks still running for a session outside a turn (SessionStart), which its next model call waits for. */
  readonly #running = new Map<string, Set<Promise<unknown>>>();
  /** File events fired in the background (`acceptFileEvents`). */
  readonly #background = new Set<Promise<unknown>>();
  #attributions: Attribution[] = [];
  readonly #clock: () => number;

  constructor(options: HookServiceOptions) {
    this.#engine = options.engine;
    this.#options = options;
    this.#clock = options.clock ?? Date.now;
  }

  /** Fire one event. While its command hooks run (and a while after), IDE file events are taken as theirs. */
  async #fire(event: HookEvent, signal?: AbortSignal): Promise<HookOutcome> {
    if (event.sessionId && this.#options.ignoreSession?.(event.sessionId)) return { fired: [], suppressed: [], block: null, ask: null, context: [], reminders: [], feedback: [], cause: event.cause };
    const commands = this.#engine
      .matching(event)
      .filter((hook) => hook.action.type === "command" && canFire(event.cause, hook.id))
      .map((hook) => hook.id);
    const window: Attribution | undefined = commands.length > 0 ? { path: null, sessionId: event.sessionId, cause: causedBy(event.cause, commands), until: Number.POSITIVE_INFINITY } : undefined;
    if (window) this.#attributions.push(window);
    try {
      const outcome=await this.#engine.fire(event, signal);
      let external:Awaited<ReturnType<NonNullable<HookServiceOptions["external"]>>>|undefined;
      try{external=await this.#options.external?.(event,signal);}catch{external={context:[],denied:"Plugin hook failed."};}
      if(!external)return outcome;
      const contextual=["PreToolUse","UserPromptSubmit","SessionStart"].includes(event.trigger);
      const blocking=["PreToolUse","UserPromptSubmit","PreTaskExec","Stop"].includes(event.trigger);
      const feedback=[...(contextual?[]:external.context),...(!blocking&&external.denied?[external.denied]:[])];
      return {...outcome,context:[...outcome.context,...(contextual?external.context:[])],feedback:[...outcome.feedback,...feedback],block:outcome.block??(blocking&&external.denied?{reason:external.denied,hooks:["plugin"]}:null)};
    } finally {
      if (window) window.until = this.#clock() + FILE_EVENT_ATTRIBUTION_MS;
    }
  }

  // ── The tool-action pipeline ───────────────────────────────────────────────────

  async preToolUse(call: HookCall, signal: AbortSignal): Promise<PreToolUseVerdict> {
    const outcome = await this.#fire({ trigger: "PreToolUse", sessionId: call.sessionId, turnId:call.turnId, toolCallId:call.toolCallId, cause: call.cause, toolName: call.name, toolInput: call.args }, signal);
    this.#keep(call.sessionId, "PreToolUse", outcome);
    if (outcome.block) return { decision: "deny", reason: outcome.block.reason, cause: outcome.cause };
    if (outcome.ask) return { decision: "ask", reason: outcome.ask.reason, hook: outcome.ask.hook.name };
    return outcome.context.length > 0 ? { decision: "allow", context: { text: join(outcome.context), cause: outcome.cause } } : { decision: "allow" };
  }

  async postToolUse(call: HookCall & { readonly output: string; readonly isError: boolean }, signal: AbortSignal): Promise<PostToolUseResult> {
    const outcome = await this.#fire({ trigger: "PostToolUse", sessionId: call.sessionId, turnId:call.turnId, toolCallId:call.toolCallId, cause: call.cause, toolName: call.name, toolInput: call.args, toolResponse: { output: call.output, isError: call.isError } }, signal);
    this.#keep(call.sessionId, "PostToolUse", outcome);
    return outcome.feedback.length > 0 ? { feedback: join(outcome.feedback), cause: outcome.cause } : { feedback: null };
  }

  // ── The turn ───────────────────────────────────────────────────────────────────

  requiresPromptAdmission(sessionId: string): boolean {
    if (this.#options.ignoreSession?.(sessionId)) return false;
    return this.#engine.matching({ trigger: "UserPromptSubmit", sessionId, cause: NO_HOOK_CAUSE }).length > 0
      || (this.#options.draftNeedsAdmission?.() ?? Boolean(this.#options.external));
  }

  async userPromptSubmit(input: { readonly sessionId: string; readonly turnId: string; readonly prompt: string }, signal: AbortSignal): Promise<PromptVerdict> {
    const outcome = await this.#fire({ trigger: "UserPromptSubmit", sessionId: input.sessionId, cause: NO_HOOK_CAUSE, prompt: input.prompt }, signal);
    this.#keep(input.sessionId, "UserPromptSubmit", outcome);
    if (outcome.block) return { decision: "block", reason: outcome.block.reason, cause: outcome.cause };
    if (outcome.ask && !(await this.#askUser(outcome.ask, "UserPromptSubmit", input.sessionId, input.turnId, signal))) return { decision: "block", reason: `The user didn't allow it. ${outcome.ask.reason}`, cause: outcome.cause };
    return outcome.context.length > 0 ? { decision: "continue", context: { text: join(outcome.context), cause: outcome.cause } } : { decision: "continue" };
  }

  async stop(input: { readonly sessionId: string; readonly turnId: string; readonly cause: HookCause }, signal: AbortSignal): Promise<StopVerdict> {
    const outcome = await this.#fire({ trigger: "Stop", sessionId: input.sessionId, cause: input.cause }, signal);
    this.#keep(input.sessionId, "Stop", outcome);
    return outcome.block ? { decision: "continue", reason: outcome.block.reason, cause: outcome.cause } : { decision: "stop" };
  }

  async preCompact(input: { readonly sessionId: string; readonly turnId: string }, signal: AbortSignal): Promise<void> {
    this.#keep(input.sessionId, "PreCompact", await this.#fire({ trigger: "PreCompact", sessionId: input.sessionId, cause: NO_HOOK_CAUSE }, signal));
  }

  /** The reminders for the session's next model call, once each. Waits for its SessionStart hooks first. */
  async reminders(sessionId: string, signal?: AbortSignal): Promise<readonly HookInjection[]> {
    const running = this.#running.get(sessionId);
    if (running && running.size > 0) {
      const aborted = new Promise<void>((resolve) => signal?.addEventListener("abort", () => resolve(), { once: true }));
      await Promise.race([Promise.allSettled([...running]), aborted]);
    }
    const mine = this.#pending.get(sessionId) ?? [];
    this.#pending.delete(sessionId);
    return [...this.#anySession.splice(0), ...mine];
  }

  // ── Session events ─────────────────────────────────────────────────────────────

  /** Fire SessionStart for new sessions (the engine's `session.created` event). Returns the unsubscribe function. */
  attach(events: { subscribe(listener: (event: { readonly type: string; readonly data: unknown }) => void): () => void }): () => void {
    return events.subscribe((event) => {
      if (event.type !== "session.created") return;
      const data = event.data;
      if (typeof data !== "object" || data === null || !("sessionId" in data) || typeof data.sessionId !== "string") return;
      void this.sessionStarted(data.sessionId);
    });
  }

  /** SessionStart: its stdout and agent prompts go to the session's first model call. */
  sessionStarted(sessionId: string): Promise<FiredSummary> {
    const running = this.#fire({ trigger: "SessionStart", sessionId, cause: NO_HOOK_CAUSE }).then((outcome) => {
      this.#keep(sessionId, "SessionStart", outcome);
      return summary(outcome);
    });
    const set = this.#running.get(sessionId) ?? new Set<Promise<unknown>>();
    this.#running.set(sessionId, set);
    set.add(running);
    void running.finally(() => {
      set.delete(running);
      if (set.size === 0) this.#running.delete(sessionId);
    }).catch(()=>{});
    return running;
  }

  // ── IDE file events ────────────────────────────────────────────────────────────

  /**
   * A file created, saved, or deleted in the IDE. When the agent edited that file, or a command
   * hook was running, shortly before, the event carries that session and hook chain, so a hook
   * whose own edits come back as file events can't fire itself without bound (R5.6).
   */
  async fileEvent(event: FileHookEvent, signal?: AbortSignal): Promise<FiredSummary> {
    const hookEvent = this.#fileHookEvent(event);
    const outcome = await this.#fire(hookEvent, signal);
    this.#keep(hookEvent.sessionId, event.trigger, outcome);
    return summary(outcome);
  }

  /**
   * `POST /mermaide/v1/hooks/events`: take the IDE's events and fire their hooks after answering
   * (a lint hook may take a minute). Returns how many hooks they start.
   */
  acceptFileEvents(events: readonly FileHookEvent[]): { readonly events: number; readonly hooks: number } {
    let hooks = 0;
    for (const raw of events) {
      const event = this.#fileHookEvent(raw);
      hooks += this.#engine.matching(event).filter((hook) => canFire(event.cause, hook.id)).length;
      const running = this.#fire(event)
        .then((outcome) => this.#keep(event.sessionId, raw.trigger, outcome))
        .catch((error: unknown) => this.#options.log?.("file event hooks failed", { trigger: raw.trigger, path: raw.path, message: error instanceof Error ? error.message : String(error) }));
      this.#background.add(running);
      void running.finally(() => this.#background.delete(running));
    }
    return { events: events.length, hooks };
  }

  /** Resolves once the file events taken so far have run their hooks. */
  async idle(): Promise<void> {
    while (this.#background.size > 0) await Promise.allSettled([...this.#background]);
  }

  /** Files a tool call changed: the IDE's events for them in the next while are this call's. */
  filesEdited(input: { readonly sessionId: string; readonly files: readonly string[]; readonly cause: HookCause }): void {
    const until = this.#clock() + FILE_EVENT_ATTRIBUTION_MS;
    for (const file of input.files) this.#attributions.push({ path: path.resolve(this.#options.workspace, file), sessionId: input.sessionId, cause: input.cause, until });
  }

  #fileHookEvent(event: FileHookEvent): HookEvent & { readonly sessionId: string | null } {
    const now = this.#clock();
    this.#attributions = this.#attributions.filter((entry) => entry.until >= now);
    const file = path.resolve(this.#options.workspace, event.path);
    const matches = this.#attributions.filter((entry) => entry.path === null || entry.path === file);
    // An edit of this very file names the session; otherwise a running hook's.
    const session = matches.find((entry) => entry.path !== null && entry.sessionId !== null) ?? matches.find((entry) => entry.sessionId !== null);
    return { trigger: event.trigger, sessionId: session?.sessionId ?? null, cause: mergeCauses(matches.map((entry) => entry.cause)), filePath: event.path };
  }

  // ── The spec engine (task 5.x) ─────────────────────────────────────────────────

  /** Git shims attach to the existing workspace Core; nested commits are denied. */
  async gitHook(input: { trigger: "PreCommit" | "PostCommit"; sessionId?: string | undefined }, signal?: AbortSignal): Promise<{ allowed: boolean; message: string }> {
    if (this.#gitActive) return { allowed: false, message: "Recursive or concurrent Git hook invocation refused." };
    this.#gitActive = true;
    try {
      const sessionId = input.sessionId ?? null;
      const outcome = await this.#fire({ trigger: input.trigger, sessionId, cause: NO_HOOK_CAUSE }, signal);
      this.#keep(sessionId, input.trigger, outcome);
      if (outcome.block) return { allowed: false, message: outcome.block.reason };
      if (outcome.ask && (!sessionId || !(await this.#askUser(outcome.ask, input.trigger, sessionId, null, signal)))) return { allowed: false, message: "The Git hook requires an explicit session approval." };
      const failed = outcome.fired.map(id => ({ id, run: this.#engine.lastRun(id) })).find(entry => entry.run?.result === "failed" || entry.run?.result === "timeout");
      if (signal?.aborted || failed) return { allowed: false, message: signal?.aborted ? "Git hook execution stopped." : `Git hook ${failed!.id} failed (${failed!.run!.code ?? failed!.run!.result}).` };
      return { allowed: true, message: outcome.feedback.join("\n").slice(0, 8192) };
    } finally { this.#gitActive = false; }
  }

  async taskStarting(input: { readonly sessionId: string; readonly turnId?: string | null; readonly task: SpecTaskRef; readonly cause?: HookCause }, signal?: AbortSignal): Promise<TaskVerdict> {
    const outcome = await this.#fire({ trigger: "PreTaskExec", sessionId: input.sessionId, cause: input.cause ?? NO_HOOK_CAUSE, task: input.task }, signal);
    this.#keep(input.sessionId, "PreTaskExec", outcome);
    if (outcome.block) return { decision: "block", reason: outcome.block.reason, cause: outcome.cause };
    if (outcome.ask && !(await this.#askUser(outcome.ask, "PreTaskExec", input.sessionId, input.turnId ?? null, signal))) return { decision: "block", reason: `The user didn't allow it. ${outcome.ask.reason}`, cause: outcome.cause };
    return { decision: "run" };
  }

  async taskFinished(input: { readonly sessionId: string; readonly task: SpecTaskRef & { readonly outcome: "done" | "failed" }; readonly cause?: HookCause }, signal?: AbortSignal): Promise<FiredSummary> {
    const outcome = await this.#fire({ trigger: "PostTaskExec", sessionId: input.sessionId, cause: input.cause ?? NO_HOOK_CAUSE, task: input.task }, signal);
    this.#keep(input.sessionId, "PostTaskExec", outcome);
    return summary(outcome);
  }

  // ── Helpers ────────────────────────────────────────────────────────────────────

  /**
   * Queue what an outcome has for the next model call: agent prompts always; SessionStart's
   * stdout and exit-2 stderr of triggers whose own step doesn't carry them to the model.
   */
  #keep(sessionId: string | null, trigger: HookTrigger, outcome: HookOutcome): void {
    const texts = [...outcome.reminders];
    if (trigger === "SessionStart") texts.push(...outcome.context);
    if (trigger !== "PostToolUse") texts.push(...outcome.feedback.map((text) => `A ${trigger} hook reported:\n${text}`));
    if (texts.length === 0) return;
    const queue = sessionId === null ? this.#anySession : (this.#pending.get(sessionId) ?? []);
    if (sessionId !== null) this.#pending.set(sessionId, queue);
    for (const text of texts) queue.push({ text, cause: outcome.cause });
    if (queue.length > MAX_PENDING_REMINDERS) {
      const dropped = queue.splice(0, queue.length - MAX_PENDING_REMINDERS);
      this.#options.log?.("hook reminders were dropped: too many waiting for a model call", { sessionId, dropped: dropped.length });
    }
  }

  /** Ask the user with a `hook` card; true only for an explicit Allow. Without cards, the ask blocks. */
  async #askUser(ask: HookAsk, event: HookTrigger, sessionId: string, turnId: string | null, signal: AbortSignal | undefined): Promise<boolean> {
    const attention = this.#options.attention;
    if (!attention) return false;
    const raised = attention.raiseAttention({
      kind: "hook",
      sessionId: SessionId.parse(sessionId),
      turnId: turnId === null ? null : TurnId.parse(turnId),
      source: `hook:${ask.hook.id}:${randomUUID()}`,
      summary: `The hook "${ask.hook.name}" asks: ${ask.reason}`,
      detail: { hook: ask.hook.name, event, toolName: null, reason: ask.reason },
    });
    if (!raised.ok) {
      this.#options.log?.("a hook's ask couldn't be shown, so it blocks", { hook: ask.hook.id, sessionId, message: raised.error.message });
      return false;
    }
    const card = await attention.whenResolved(raised.value.id, signal);
    return card?.status === "answered" && card.answer?.optionId === "allow";
  }
}

const summary = (outcome: HookOutcome): FiredSummary => ({ fired: outcome.fired, suppressed: outcome.suppressed });
