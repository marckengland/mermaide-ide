/**
 * The loop guards of one turn (R2.7, design: "Read-only churn breaker"): the read-only churn
 * breaker, and Gemini's three loop-detection tiers (`loop-detection.ts`). Each warns the model
 * once; the next time it trips, the turn stops with a summary card.
 */
import type { HistoryMessage, LoopGuard, SessionId, ToolEffect, TurnId } from "@mermaide/protocol";
import type { ModelRequest } from "../turn/model.ts";
import { LoopDetector, loopFeedback, TOOL_CALL_LOOP_THRESHOLD, CONTENT_LOOP_THRESHOLD, type LoopCheckPass, type LoopCheckReply, type LoopFound } from "./loop-detection.ts";

export interface LoopGuardConfig {
  /** All the loop guards at once. */
  readonly enabled: boolean;
  /** Read-only calls in a row before the reminder (N); the turn stops at 2N. 0 turns the churn breaker off. */
  readonly readOnlyLimit: number;
  /** How many times a cycle of identical tool calls may repeat. 0 turns the tier off. */
  readonly toolCallRepeats: number;
  /** How many times a chunk of streamed text may repeat close together. 0 turns the tier off. */
  readonly textRepeats: number;
  /** The periodic model check (it also needs a `loopCheck` model). */
  readonly modelCheck: boolean;
}

export const DEFAULT_READ_ONLY_LIMIT = 15;

export const DEFAULT_LOOP_GUARDS: LoopGuardConfig = {
  enabled: true,
  readOnlyLimit: DEFAULT_READ_ONLY_LIMIT,
  toolCallRepeats: TOOL_CALL_LOOP_THRESHOLD,
  textRepeats: CONTENT_LOOP_THRESHOLD,
  modelCheck: true,
};

/**
 * Model-check calls use negative steps, which no turn step uses (turn steps start at 1 and
 * titles use 0), so their usage is told apart from the user's turn.
 */
export const LOOP_CHECK_STEP = -1;
export const LOOP_CONFIRM_STEP = -2;

/**
 * Runs a loop-check model call for a turn. The `check` pass is the `cheap` role, `confirm` the
 * turn's own model. It must keep a session pinned to a local model, and local-only mode, on
 * local models, and say `unavailable` when it can't.
 */
export type LoopCheckModel = (input: {
  readonly sessionId: SessionId;
  readonly turnId: TurnId;
  /** The model the turn runs on; null is the default role's chain. */
  readonly model: string | null;
  readonly pass: LoopCheckPass;
  readonly request: ModelRequest;
  readonly signal: AbortSignal;
}) => Promise<LoopCheckReply>;

/** What a guard found. */
export interface LoopFinding {
  readonly guard: LoopGuard;
  /** In English, for the model and the logs. */
  readonly detail: string;
  readonly tool: string | null;
  readonly readOnlyStreak: number | null;
}

export type GuardVerdict = { readonly kind: "ok" } | { readonly kind: "warn"; readonly findings: readonly LoopFinding[] } | { readonly kind: "stop"; readonly finding: LoopFinding };

const OK: GuardVerdict = { kind: "ok" };

export interface GuardedCall {
  readonly name: string;
  readonly args: unknown;
  readonly effect: ToolEffect;
  /** A call that asks the user (the `question` tool): the answer is new input, not churn. */
  readonly asksUser: boolean;
}

/** The reminder the churn breaker sends at N read-only calls in a row. */
export const churnReminder = (streak: number): string =>
  `Note from Mermaide: you've made ${streak} read-only tool calls in a row without changing anything or answering. Act on what you've found, or answer the user now. If the reading goes on without progress, Mermaide will stop this turn.`;

/** What the model is told after a guard's first finding. */
export function warningText(finding: LoopFinding): string {
  return finding.guard === "read_only_churn" ? churnReminder(finding.readOnlyStreak ?? 0) : loopFeedback(finding.detail);
}

/** The inline notice the user sees when the model is warned. */
export function warningNotice(finding: LoopFinding): string {
  switch (finding.guard) {
    case "read_only_churn":
      return `The agent made ${finding.readOnlyStreak ?? 0} read-only calls in a row, so it was reminded to act or answer.`;
    case "tool_cycle":
      return `The agent repeated the same tool calls${finding.tool ? ` (${finding.tool})` : ""}, so they didn't run again and it was warned.`;
    case "repeated_text":
      return "The agent kept repeating the same text, so it was cut off and warned.";
    case "model_check":
      return "A loop check found the agent going in circles, so it was warned.";
    default: {
      const _exhaustive: never = finding.guard;
      return _exhaustive;
    }
  }
}

/** The turn's error when a guard stops it. The IDE builds its own translated text from the stop. */
export function stopMessage(finding: LoopFinding): string {
  switch (finding.guard) {
    case "read_only_churn":
      return `Stopped: ${finding.readOnlyStreak ?? 0} read-only calls without progress.`;
    case "tool_cycle":
      return `Stopped: the agent kept repeating the same tool calls${finding.tool ? ` (${finding.tool})` : ""}.`;
    case "repeated_text":
      return "Stopped: the agent kept repeating the same text.";
    case "model_check":
      return "Stopped: a loop check found the agent going in circles.";
    default: {
      const _exhaustive: never = finding.guard;
      return _exhaustive;
    }
  }
}

const fromDetection = (result: LoopFound): LoopFinding => ({ guard: result.type, detail: result.detail, tool: result.tool, readOnlyStreak: null });

/**
 * Counts read-only calls in a row. Anything else (an edit, a command, a question to the user)
 * or a steering message resets it, and with it the warning, since that's progress.
 */
export class ChurnBreaker {
  readonly #limit: number;
  #streak = 0;
  /** The streak at the reminder, or null before it. */
  #warnedAt: number | null = null;

  constructor(limit: number) {
    this.#limit = limit;
  }

  get streak(): number {
    return this.#streak;
  }

  /** Count a step's calls; the verdict is for the step as a whole. */
  add(calls: readonly GuardedCall[]): GuardVerdict {
    if (this.#limit <= 0) return OK;
    for (const call of calls) {
      if (call.effect === "read-only" && !call.asksUser) this.#streak += 1;
      else this.reset();
    }
    const finding = (): LoopFinding => ({ guard: "read_only_churn", detail: `${this.#streak} read-only tool calls in a row`, tool: null, readOnlyStreak: this.#streak });
    if (this.#warnedAt === null) {
      if (this.#streak < this.#limit) return OK;
      this.#warnedAt = this.#streak;
      return { kind: "warn", findings: [finding()] };
    }
    // At 2N, or one step after a reminder that came late (a step with many reads at once).
    return this.#streak >= Math.max(2 * this.#limit, this.#warnedAt + 1) ? { kind: "stop", finding: finding() } : OK;
  }

  reset(): void {
    this.#streak = 0;
    this.#warnedAt = null;
  }
}

/** The guards of one turn. The engine keeps one per running turn, in memory. */
export class TurnLoopGuard {
  readonly #enabled: boolean;
  readonly #churn: ChurnBreaker;
  readonly #detector: LoopDetector;
  /** Warnings found in a step, sent to the model at its tool boundary. */
  #pending: LoopFinding[] = [];

  constructor(options: {
    readonly config: LoopGuardConfig;
    readonly prompt: string;
    readonly history: () => readonly HistoryMessage[];
    /** Runs one model-check pass; absent turns the model check off. */
    readonly runCheck?: (pass: LoopCheckPass, system: string, messages: readonly HistoryMessage[], signal: AbortSignal) => Promise<LoopCheckReply>;
  }) {
    const { config } = options;
    this.#enabled = config.enabled;
    this.#churn = new ChurnBreaker(config.readOnlyLimit);
    const runCheck = options.runCheck;
    this.#detector = new LoopDetector({
      config: { toolCallRepeats: config.toolCallRepeats, contentRepeats: config.textRepeats, modelCheck: config.modelCheck },
      ...(runCheck ? { runner: ({ pass, system, messages, signal }) => runCheck(pass, system, messages, signal) } : {}),
      history: options.history,
      userPrompt: options.prompt,
    });
  }

  get readOnlyStreak(): number {
    return this.#churn.streak;
  }

  /** Warnings waiting for the next tool boundary. */
  get pending(): readonly LoopFinding[] {
    return this.#pending;
  }

  /** The tool calls of a model step, in order. A tool-cycle warning means the step's calls don't run. */
  toolCalls(calls: readonly GuardedCall[]): GuardVerdict {
    if (!this.#enabled) return OK;
    let detected: LoopFound | undefined;
    for (const call of calls) {
      const result = this.#detector.addToolCall(call);
      if (result.type !== null) detected = result;
    }
    const churn = this.#churn.add(calls);
    if (detected && detected.count > 1) return { kind: "stop", finding: fromDetection(detected) };
    if (churn.kind === "stop") return churn;
    const findings = [...(detected ? [fromDetection(detected)] : []), ...(churn.kind === "warn" ? churn.findings : [])];
    if (findings.length === 0) return OK;
    this.#pending.push(...findings);
    return { kind: "warn", findings };
  }

  /** A piece of streamed text. On a finding the engine cuts the stream off. */
  text(delta: string): GuardVerdict {
    if (!this.#enabled) return OK;
    const result = this.#detector.addContent(delta);
    if (result.type === null) return OK;
    return result.count > 1 ? { kind: "stop", finding: fromDetection(result) } : { kind: "warn", findings: [fromDetection(result)] };
  }

  /** At a tool boundary, before the next model call: the periodic model check. */
  async boundary(signal: AbortSignal): Promise<GuardVerdict> {
    // A warning already on its way is enough for this step.
    if (!this.#enabled || this.#pending.length > 0) return OK;
    const result = await this.#detector.turnStarted(signal);
    if (result.type === null) return OK;
    if (result.count > 1) return { kind: "stop", finding: fromDetection(result) };
    const finding = fromDetection(result);
    this.#pending.push(finding);
    return { kind: "warn", findings: [finding] };
  }

  /** The model got the warnings: the detector may now count the next loop as the second. */
  delivered(): void {
    this.#pending = [];
    this.#detector.clearDetection();
  }

  /** The user spoke (a steering message): new input, so the read-only streak starts over. */
  userSpoke(): void {
    this.#churn.reset();
  }
}
