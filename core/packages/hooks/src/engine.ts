// The hooks engine (R5; design: "Hooks"). `fire` takes one event, picks the enabled hooks of its
// trigger whose matcher matches (tool names through the connector alias table, so a Kiro hook's
// `fs_write` matches Mermaide's `write`; file paths workspace-relative), drops the ones the
// recursion guard stops, runs the rest at once, and folds their results into one outcome:
//
// - `agent` actions: their prompt is a reminder for the session's next model call.
// - `command` actions: exit 0 lets the action go on, and stdout is context for the model on
//   SessionStart, UserPromptSubmit, and PreToolUse. A JSON stdout may carry `permissionDecision`
//   (allow, deny, or ask) with `permissionDecisionReason`, top level or under
//   `hookSpecificOutput` (Kiro's and Claude Code's shape), and `additionalContext`.
//   Exit 2 blocks PreToolUse, UserPromptSubmit, and PreTaskExec (and keeps a turn from ending on
//   Stop), with stderr for the model; on other triggers stderr is feedback. Any other exit code,
//   a timeout, or a command that can't start is logged and blocks nothing.
//
// Everything that reaches the model is redacted first. The hooks come from the config
// compiler's last compile, read on each event, so an edited hook file applies once the config
// watcher has recompiled.
import path from "node:path";
import { KIRO_TOOL_ALIASES, matchesTool, type ConfigItem, type ToolAliasMap } from "@mermaide/config";
import { canFire, causedBy, NO_HOOK_CAUSE as NO_CAUSE, type HookCause } from "@mermaide/engine";
import { pathBelow } from "@mermaide/policy";
import { BLOCKING_TRIGGERS, compileHooks, CONTEXT_TRIGGERS, DEFAULT_HOOK_TIMEOUT_SEC, FILE_TRIGGERS, TOOL_TRIGGERS, type CompiledHooks, type HookDefinition, type HookEntryInfo, type HookProblem, type HookTrigger } from "./definitions.ts";
import type { CommandOutcome, CommandRun } from "./runner.ts";

/** One event a hook may fire on. */
export interface HookEvent {
  readonly trigger: HookTrigger;
  readonly turnId?:string;
  readonly toolCallId?:string;
  /** The session it happened in; null for an IDE file event that names none. */
  readonly sessionId: string | null;
  /** The hooks that caused it (R5.6). */
  readonly cause: HookCause;
  /** Mermaide's tool name, for PreToolUse and PostToolUse. */
  readonly toolName?: string;
  readonly toolInput?: unknown;
  /** PostToolUse: the redacted result. */
  readonly toolResponse?: { readonly output: string; readonly isError: boolean };
  /** File triggers: the file, absolute or relative to the workspace. */
  readonly filePath?: string;
  readonly prompt?: string;
  /** PreTaskExec and PostTaskExec: the spec task, as the spec engine describes it. */
  readonly task?: unknown;
}

export interface HookAsk {
  readonly hook: HookDefinition;
  readonly reason: string;
}

export interface HookOutcome {
  /** The hooks that ran, by id. */
  readonly fired: readonly string[];
  /** Matching hooks the recursion guard kept from firing. */
  readonly suppressed: readonly string[];
  /** Why the action is blocked (exit 2 or `permissionDecision: "deny"` on a blocking trigger), or null. */
  readonly block: { readonly reason: string; readonly hooks: readonly string[] } | null;
  /** A hook's `permissionDecision: "ask"` (the first one), when nothing blocked. */
  readonly ask: HookAsk | null;
  /** Exit-0 stdout on context triggers. */
  readonly context: readonly string[];
  /** Agent-action prompts, for the next model call. */
  readonly reminders: readonly string[];
  /** Exit-2 stderr on triggers it doesn't block. */
  readonly feedback: readonly string[];
  /** The cause of whatever the hooks' output leads to. */
  readonly cause: HookCause;
}

export interface HookEngineOptions {
  /** The config's winning items (`ConfigService.last?.effective`), read on each event. */
  readonly items: () => readonly ConfigItem[];
  /** Recheck the original config item immediately before either kind of action runs. */
  readonly admitted?: (item: ConfigItem) => boolean;
  readonly workspace: string;
  /** Runs a command hook (`CommandRunner.run`). */
  readonly run: (input: CommandRun) => Promise<CommandOutcome>;
  /** The Core's redactor: every text that reaches the model goes through it. */
  readonly redact: (text: string) => string;
  /** Tool alias tables for matchers (default: Kiro's). */
  readonly aliases?: readonly ToolAliasMap[];
  readonly log?: (message: string, data: Readonly<Record<string, unknown>>) => void;
}

/** Longest text a single hook may send to the model. */
const MAX_HOOK_TEXT = 8_000;
const clip = (text: string): string => (text.length > MAX_HOOK_TEXT ? `${text.slice(0, MAX_HOOK_TEXT)}\n… [hook output cut at ${MAX_HOOK_TEXT} characters]` : text);

type Decision = { readonly decision?: "allow" | "deny" | "ask"; readonly reason?: string; readonly context?: string };

/** A JSON stdout's decision fields, or null when stdout isn't a JSON object. */
export function parseHookOutput(stdout: string): Decision | null {
  const trimmed = stdout.trim();
  if (!trimmed.startsWith("{")) return null;
  let json: unknown;
  try {
    json = JSON.parse(trimmed);
  } catch {
    return null;
  }
  if (typeof json !== "object" || json === null || Array.isArray(json)) return null;
  const top = json as Record<string, unknown>;
  const nested = typeof top.hookSpecificOutput === "object" && top.hookSpecificOutput !== null ? (top.hookSpecificOutput as Record<string, unknown>) : {};
  const pick = (key: string): unknown => nested[key] ?? top[key];
  const decision = pick("permissionDecision");
  const reason = pick("permissionDecisionReason");
  const context = pick("additionalContext");
  return {
    ...(decision === "allow" || decision === "deny" || decision === "ask" ? { decision } : {}),
    ...(typeof reason === "string" && reason.trim() !== "" ? { reason: reason.trim() } : {}),
    ...(typeof context === "string" && context.trim() !== "" ? { context: context.trim() } : {}),
  };
}

/** How a hook's last run ended, for the Hooks view (kept in memory, not saved). */
export interface HookRunRecord {
  readonly at: string;
  /** passed: exit 0; blocked: exit 2; failed: another exit code, or it didn't start; timeout; agent: its prompt was queued. */
  readonly result: "passed" | "blocked" | "failed" | "timeout" | "agent";
  readonly code: number | null;
  readonly ms: number;
  readonly trigger: HookTrigger;
}

/** What "Run now" returns: the outcome with its output, redacted and cut. */
export interface HookRunNow extends HookRunRecord {
  readonly id: string;
  readonly stdout: string;
  readonly stderr: string;
}

/** Output "Run now" shows. */
const MAX_RUN_OUTPUT = 4_000;

export class HookEngine {
  readonly #options: HookEngineOptions;
  #compiledFrom: readonly ConfigItem[] | undefined;
  #compiled: CompiledHooks & { readonly entries: readonly HookEntryInfo[] } = { hooks: [], problems: [], entries: [] };
  readonly #lastRuns = new Map<string, HookRunRecord>();

  constructor(options: HookEngineOptions) {
    this.#options = options;
  }

  /** The hooks in force now, compiled again whenever the config's items change. */
  get hooks(): readonly HookDefinition[] {
    return this.#current().hooks;
  }

  get problems(): readonly HookProblem[] {
    return this.#current().problems;
  }

  /** Every usable entry, disabled ones included. */
  get entries(): readonly HookEntryInfo[] {
    return this.#current().entries;
  }

  /** How the hook's last run since the Core started ended, if it ran. */
  lastRun(id: string): HookRunRecord | undefined {
    return this.#lastRuns.get(id);
  }

  /**
   * Run one command hook now, by hand (the Hooks view's "Run now"), with its trigger's event and
   * no session. It goes through the same runner (sandbox, `$env:`, timeout) as a fired hook, and
   * its outcome is recorded as its last run. Undefined when there's no such enabled command hook.
   */
  async runNow(id: string, signal?: AbortSignal): Promise<HookRunNow | undefined> {
    const hook = this.hooks.find((candidate) => candidate.id === id);
    if (!hook || hook.action.type !== "command") return undefined;
    const started = Date.now();
    const ran = await this.#runOne(hook, { trigger: hook.trigger, sessionId: null, cause: NO_CAUSE }, signal);
    if (!ran) return undefined;
    const { outcome } = ran;
    const record = this.#lastRuns.get(hook.id) ?? { at: new Date(started).toISOString(), result: "failed" as const, code: null, ms: Date.now() - started, trigger: hook.trigger };
    const text = (value: string) => {
      const redacted = this.#options.redact(value);
      return redacted.length > MAX_RUN_OUTPUT ? `${redacted.slice(0, MAX_RUN_OUTPUT)}\n…` : redacted;
    };
    const streams = outcome !== "agent" && (outcome.kind === "exited" || outcome.kind === "timeout") ? { stdout: text(outcome.stdout), stderr: text(outcome.stderr) } : { stdout: "", stderr: outcome !== "agent" && outcome.kind === "failed" ? text(outcome.message) : "" };
    return { id: hook.id, ...record, ...streams };
  }

  #current(): CompiledHooks & { readonly entries: readonly HookEntryInfo[] } {
    const items = this.#options.items();
    if (items !== this.#compiledFrom) {
      this.#compiledFrom = items;
      this.#compiled = compileHooks(items);
      for (const problem of this.#compiled.problems) this.#options.log?.("a hook can't be used", { file: problem.file, path: problem.path, message: problem.message });
    }
    return this.#compiled;
  }

  /** The enabled hooks of the event's trigger whose matcher matches it, before the recursion guard. */
  matching(event: HookEvent): HookDefinition[] {
    return this.hooks.filter((hook) => hook.trigger === event.trigger && this.#matches(hook, event));
  }

  #matches(hook: HookDefinition, event: HookEvent): boolean {
    if (hook.matcher === null) return true;
    if (TOOL_TRIGGERS.has(hook.trigger)) return event.toolName !== undefined && matchesTool({ matcher: hook.matcher, tool: event.toolName, tables: this.#options.aliases ?? [KIRO_TOOL_ALIASES] });
    if (FILE_TRIGGERS.has(hook.trigger)) {
      if (event.filePath === undefined || !hook.pattern) return false;
      const absolute = path.resolve(this.#options.workspace, event.filePath);
      // Workspace-relative however the path spells the workspace; outside it, only the absolute path.
      const relative = pathBelow(this.#options.workspace, absolute);
      return (relative !== undefined && hook.pattern.test(relative)) || hook.pattern.test(absolute);
    }
    // Other triggers have nothing to match against: a matcher there doesn't narrow them.
    return true;
  }

  /** Run the hooks for one event. Never throws: a hook that can't run is logged and blocks nothing. */
  async fire(event: HookEvent, signal?: AbortSignal): Promise<HookOutcome> {
    const matching = this.matching(event);
    const hooks = matching.filter((hook) => canFire(event.cause, hook.id));
    const suppressed = matching.filter((hook) => !hooks.includes(hook)).map((hook) => hook.id);
    if (suppressed.length > 0) this.#options.log?.("the recursion guard stopped hooks", { trigger: event.trigger, sessionId: event.sessionId, hooks: suppressed, cause: event.cause.hooks, depth: event.cause.depth });
    const results = (await Promise.all(hooks.map((hook) => this.#runOne(hook, event, signal)))).flatMap((result) => result ?? []);
    const fired = results.map((result) => result.hook.id);
    const unadmitted = hooks.filter((hook) => !fired.includes(hook.id)).map((hook) => hook.id);
    const redact = (text: string) => clip(this.#options.redact(text));
    const blocks: { reason: string; hook: string }[] = [];
    const asks: HookAsk[] = [];
    const context: string[] = [];
    const reminders: string[] = [];
    const feedback: string[] = [];
    const blocking = BLOCKING_TRIGGERS.has(event.trigger);
    for (const { hook, outcome } of results) {
      if (outcome === "agent") {
        if (hook.action.type === "agent") reminders.push(redact(hook.action.prompt));
        continue;
      }
      if (outcome.kind !== "exited") continue;
      if (outcome.code === 0) {
        const parsed = parseHookOutput(outcome.stdout);
        if (blocking && parsed?.decision === "deny") blocks.push({ reason: redact(parsed.reason ?? `the hook "${hook.name}" denied it`), hook: hook.id });
        if (blocking && parsed?.decision === "ask") asks.push({ hook, reason: redact(parsed.reason ?? `the hook "${hook.name}" asks before this runs`) });
        const said = parsed ? parsed.context : outcome.stdout.trim();
        if (CONTEXT_TRIGGERS.has(event.trigger) && said) context.push(redact(said));
        continue;
      }
      if (outcome.code === 2) {
        const said = outcome.stderr.trim() || `the hook "${hook.name}" exited with code 2`;
        if (blocking) blocks.push({ reason: redact(said), hook: hook.id });
        else feedback.push(redact(said));
      }
    }
    return {
      fired,
      suppressed: [...suppressed, ...unadmitted],
      block: blocks.length > 0 ? { reason: blocks.map((block) => block.reason).join("\n\n"), hooks: blocks.map((block) => block.hook) } : null,
      ask: blocks.length === 0 ? (asks[0] ?? null) : null,
      context,
      reminders,
      feedback,
      cause: causedBy(event.cause, fired),
    };
  }

  async #runOne(hook: HookDefinition, event: HookEvent, signal: AbortSignal | undefined): Promise<{ readonly hook: HookDefinition; readonly outcome: CommandOutcome | "agent" } | undefined> {
    const admitted = this.#options.admitted;
    const item = this.#compiledFrom?.find((candidate) => candidate.kind === "hook" && candidate.scope === hook.scope && candidate.source.connector === hook.origin && candidate.source.path === hook.file && hook.id.startsWith(`${candidate.id}/`));
    if (admitted) {
      let allowed = false;
      try { allowed = item !== undefined && admitted(item); } catch { /* An unavailable approval cannot authorize cached content. */ }
      if (!allowed) { this.#options.log?.("a hook source is no longer admitted; it did not run", { hook: hook.id, trigger: event.trigger }); return undefined; }
    }
    const log = this.#options.log;
    const started = Date.now();
    if (hook.action.type === "agent") {
      this.#lastRuns.set(hook.id, { at: new Date(started).toISOString(), result: "agent", code: null, ms: 0, trigger: event.trigger });
      return { hook, outcome: "agent" };
    }
    let outcome: CommandOutcome;
    try {
      outcome = await this.#options.run({
        command: hook.action.command,
        cwd: this.#options.workspace,
        input: this.#stdin(event),
        timeoutSec: hook.action.timeout ?? DEFAULT_HOOK_TIMEOUT_SEC,
        ...(item?.pearl ? { literalConfig: item.pearl.literalConfig } : {}),
        ...(item?.pearl?.root && item.pearl.dataRoot ? { pearl: { root: item.pearl.root, dataRoot: item.pearl.dataRoot, admitted: () => this.#options.admitted?.(item) ?? false } } : {}),
        env: { ...item?.pearl?.env, MERMAIDE_HOOK_EVENT: event.trigger, MERMAIDE_HOOK_NAME: hook.name, MERMAIDE_HOOK_CAUSE: JSON.stringify(causedBy(event.cause, [hook.id])) },
        label: `hook:${hook.name}`,
        ...(event.sessionId ? { sessionId: event.sessionId } : {}),
        ...(signal ? { signal } : {}),
      });
    } catch (error) {
      outcome = { kind: "failed", message: error instanceof Error ? error.message : String(error) };
    }
    const data = { hook: hook.id, trigger: event.trigger, sessionId: event.sessionId, ms: Date.now() - started };
    if (outcome.kind !== "aborted") {
      const result = outcome.kind === "exited" ? (outcome.code === 0 ? "passed" : outcome.code === 2 ? "blocked" : "failed") : outcome.kind;
      this.#lastRuns.set(hook.id, { at: new Date(started).toISOString(), result, code: outcome.kind === "exited" ? outcome.code : null, ms: data.ms, trigger: event.trigger });
    }
    switch (outcome.kind) {
      case "exited":
        if (outcome.code !== 0 && outcome.code !== 2) log?.("a hook command failed; nothing was blocked", { ...data, code: outcome.code });
        break;
      case "timeout":
        log?.("a hook command timed out and was stopped; nothing was blocked", { ...data, timeoutSec: hook.action.timeout ?? DEFAULT_HOOK_TIMEOUT_SEC });
        break;
      case "failed":
        log?.("a hook command didn't start; nothing was blocked", { ...data, message: outcome.message });
        break;
      case "aborted":
        break;
      default: {
        const _exhaustive: never = outcome;
        return _exhaustive;
      }
    }
    return { hook, outcome };
  }

  /** The event JSON on a command's stdin (design: "Command actions"). */
  #stdin(event: HookEvent): Record<string, unknown> {
    const workspace = this.#options.workspace;
    return {
      hook_event_name: event.trigger,
      session_id: event.sessionId,
      cwd: workspace,
      workspace,
      ...(event.toolName === undefined ? {} : { tool_name: event.toolName }),
      ...(event.toolInput === undefined ? {} : { tool_input: event.toolInput }),
      ...(event.toolResponse === undefined ? {} : { tool_response: event.toolResponse }),
      ...(event.filePath === undefined ? {} : { file_path: path.resolve(workspace, event.filePath) }),
      ...(event.prompt === undefined ? {} : { prompt: event.prompt }),
      ...(event.task === undefined ? {} : { task: event.task }),
    };
  }
}
