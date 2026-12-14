// Copyright 2025 Google LLC
// SPDX-License-Identifier: Apache-2.0
// Ported from: google-gemini/gemini-cli@2fe7c2d3f065dc40ad573d50b2091116f8a4aa18 packages/core/src/services/loopDetectionService.ts
//
// Modified by the Mermaide contributors:
// - The three tiers (repeated tool-call cycles, repeated streamed text, and the periodic model
//   check) keep Gemini's algorithm and constants. The constants are defaults of a config object,
//   so each threshold can be changed or a tier turned off.
// - `addAndCheck(event)` is split into `addToolCall` and `addContent` over Mermaide's own stream
//   events. Tool-call keys hash the arguments with sorted object keys, so the same call with its
//   arguments in another order still matches.
// - The model check goes through a `LoopCheckRunner` instead of Gemini's BaseLlmClient. It gets
//   the recent history as a text transcript in one user message, so it works with providers that
//   refuse tool blocks in a request without tools, and it asks for the JSON reply in the system
//   prompt instead of a response schema. The double check is the runner's `confirm` pass; a
//   runner that says the confirm pass is unavailable stands in for Gemini's model availability.
// - Telemetry loggers are replaced by optional `onDetected` and `onModelCheck` callbacks.
// - The recovery feedback text comes from `_recoverFromLoop` in packages/core/src/core/client.ts
//   at the same commit, with a last sentence saying what happens next.
import { createHash } from "node:crypto";
import type { ContentPart, HistoryMessage } from "@mermaide/protocol";
import { z } from "zod";

/** Gemini's constants, as defaults. */
export const TOOL_CALL_LOOP_THRESHOLD = 5;
export const MAX_TOOL_CALL_CYCLE_LENGTH = 5;
export const CONTENT_LOOP_THRESHOLD = 10;
export const CONTENT_CHUNK_SIZE = 50;
export const MAX_HISTORY_LENGTH = 5000;
/** The number of recent history messages the model check sees. */
export const LLM_LOOP_CHECK_HISTORY_COUNT = 20;
/** Model calls in one turn before the model check starts. */
export const LLM_CHECK_AFTER_TURNS = 30;
/** Model calls between checks, adjusted by the last check's confidence. */
export const DEFAULT_LLM_CHECK_INTERVAL = 10;
export const MIN_LLM_CHECK_INTERVAL = 5;
export const MAX_LLM_CHECK_INTERVAL = 15;
/** The confidence at or above which the model check counts as a loop. */
export const LLM_CONFIDENCE_THRESHOLD = 0.9;

export interface LoopDetectionConfig {
  /** Tier 1: how many times a cycle of identical calls must repeat. 0 turns the tier off. */
  readonly toolCallRepeats: number;
  /** Tier 1: the longest cycle looked for. */
  readonly maxCycleLength: number;
  /** Tier 2: how many times a chunk of text must repeat, close together. 0 turns the tier off. */
  readonly contentRepeats: number;
  readonly contentChunkSize: number;
  readonly maxHistoryLength: number;
  /** Tier 3: the periodic model check. It also needs a runner. */
  readonly modelCheck: boolean;
  readonly modelCheckAfter: number;
  readonly modelCheckInterval: number;
  readonly modelCheckMinInterval: number;
  readonly modelCheckMaxInterval: number;
  readonly modelCheckConfidence: number;
  readonly modelCheckHistory: number;
}

export const DEFAULT_LOOP_DETECTION: LoopDetectionConfig = {
  toolCallRepeats: TOOL_CALL_LOOP_THRESHOLD,
  maxCycleLength: MAX_TOOL_CALL_CYCLE_LENGTH,
  contentRepeats: CONTENT_LOOP_THRESHOLD,
  contentChunkSize: CONTENT_CHUNK_SIZE,
  maxHistoryLength: MAX_HISTORY_LENGTH,
  modelCheck: true,
  modelCheckAfter: LLM_CHECK_AFTER_TURNS,
  modelCheckInterval: DEFAULT_LLM_CHECK_INTERVAL,
  modelCheckMinInterval: MIN_LLM_CHECK_INTERVAL,
  modelCheckMaxInterval: MAX_LLM_CHECK_INTERVAL,
  modelCheckConfidence: LLM_CONFIDENCE_THRESHOLD,
  modelCheckHistory: LLM_LOOP_CHECK_HISTORY_COUNT,
};

export type LoopType = "tool_cycle" | "repeated_text" | "model_check";

/** `count` is how many loops were found in this turn so far: 1 means warn, 2 or more means stop. */
export type LoopDetectionResult =
  | { readonly count: 0; readonly type: null }
  | {
      readonly count: number;
      readonly type: LoopType;
      readonly detail: string;
      /** For a tool cycle: the tool of the call that completed the cycle. */
      readonly tool: string | null;
      /** For the model check: the pass that confirmed it. */
      readonly confirmedBy: LoopCheckPass | null;
    };

export type LoopFound = Extract<LoopDetectionResult, { type: LoopType }>;

export type LoopCheckPass = "check" | "confirm";
export type LoopCheckReply = { readonly kind: "replied"; readonly text: string } | { readonly kind: "unavailable" } | { readonly kind: "failed"; readonly message: string };
/**
 * Runs one model-check call. `check` is the first pass (Gemini's flash model; Mermaide's
 * `cheap` role), `confirm` the double check (Gemini's main model; the turn's own model).
 */
export type LoopCheckRunner = (input: { readonly pass: LoopCheckPass; readonly system: string; readonly messages: readonly HistoryMessage[]; readonly signal: AbortSignal }) => Promise<LoopCheckReply>;

export interface ModelCheckEvent {
  readonly checkConfidence: number;
  /** -1 when the confirm pass didn't run. */
  readonly confirmConfidence: number;
}

const NO_LOOP: LoopDetectionResult = { count: 0, type: null };

export const LOOP_DETECTION_SYSTEM_PROMPT = `You are a diagnostic agent that determines whether a conversational AI assistant is stuck in an unproductive loop. Analyze the conversation history (and, if provided, the original user request) to make this determination.

## What constitutes an unproductive state

An unproductive state requires BOTH of the following to be true:
1. The assistant has exhibited a repetitive pattern over at least 5 consecutive model actions (tool calls or text responses, counting only model-role turns).
2. The repetition produces NO net change or forward progress toward the user's goal.

Specific patterns to look for:
- **Alternating cycles with no net effect:** The assistant cycles between the same actions (e.g., edit_file → run_build → edit_file → run_build) where each iteration applies the same edit and encounters the same error, making zero progress. Note: alternating between actions is only a loop if the arguments and outcomes are substantively identical each cycle. If the assistant is modifying different code or getting different errors, that is debugging progress, not a loop.
- **Semantic repetition with identical outcomes:** The assistant calls the same tool with semantically equivalent arguments (same file, same line range, same content) multiple times consecutively, and each call produces the same outcome. This does NOT include build/test commands that are re-run after making code changes between invocations — re-running a build to verify a fix is normal workflow.
- **Stuck reasoning:** The assistant produces multiple consecutive text responses that restate the same plan, question, or analysis without taking any new action or making a decision. This does NOT include command output that happens to contain repeated status lines or warnings.

## What is NOT an unproductive state

You MUST distinguish repetitive-looking but productive work from true loops. The following are examples of forward progress and must NOT be flagged:

- **Cross-file batch operations:** A series of tool calls with the same tool name but targeting different files (different file paths in the arguments). For example, adding license headers to 20 files, or running the same refactoring across multiple modules.
- **Incremental same-file edits:** Multiple edits to the same file that target different line ranges, different functions, or different text content (e.g., adding docstrings to functions one by one).
- **Sequential processing:** A series of read or search operations on different files/paths to gather information.
- **Retry with variation:** Re-attempting a failed operation with modified arguments or a different approach.

## Argument analysis (critical)

When evaluating tool calls, you MUST compare the **arguments** of each call, not just the tool name. Pay close attention to:
- **File paths:** Different file paths mean different targets — this is distinct work, not repetition.
- **Line numbers and text content:** Different line ranges or different old_string/new_string values indicate distinct edits.
- **Search queries and patterns:** Different search terms indicate information gathering, not looping.

A loop exists only when the same tool is called with semantically equivalent arguments repeatedly, indicating no forward progress.

## Using the original user request

If the original user request is provided, use it to contextualize the assistant's behavior. If the request implies a batch or multi-step operation (e.g., "update all files", "refactor every module", "add tests for each function"), then repetitive tool calls with varying arguments are expected and should weigh heavily against flagging a loop.

## Reply format

Reply with only a JSON object and nothing else: {"unproductive_state_analysis": "<your reasoning on if the conversation is looping without forward progress>", "unproductive_state_confidence": <a number between 0.0 and 1.0 representing your confidence that the conversation is in an unproductive state>}`;

export const LOOP_CHECK_TASK_PROMPT = `Please analyze the conversation history to determine the possibility that the conversation is stuck in a repetitive, non-productive state. Consider the original user request when evaluating whether repeated tool calls represent legitimate batch work or an actual loop. Provide your response in the requested JSON format.`;

/** The text the model gets after the first loop, from Gemini's `_recoverFromLoop`. */
export const loopFeedback = (detail: string): string =>
  `System: Potential loop detected. Details: ${detail || "Repetitive patterns identified"}. Please take a step back and confirm you're making forward progress. If not, take a step back, analyze your previous actions and rethink how you're approaching the problem. Avoid repeating the same tool calls or responses without new results. If the loop continues, Mermaide will stop this turn.`;

const Verdict = z.object({ unproductive_state_confidence: z.number(), unproductive_state_analysis: z.string().optional() });

/** The model check's reply, from the first JSON object in its text. Null when there's none with a confidence. */
export function parseLoopVerdict(text: string): { readonly confidence: number; readonly analysis: string } | null {
  const cleaned = text.replace(/<think>[\s\S]*?<\/think>/g, "");
  const start = cleaned.indexOf("{");
  const end = cleaned.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  let value: unknown;
  try {
    value = JSON.parse(cleaned.slice(start, end + 1));
  } catch {
    return null;
  }
  const parsed = Verdict.safeParse(value);
  return parsed.success ? { confidence: parsed.data.unproductive_state_confidence, analysis: parsed.data.unproductive_state_analysis ?? "" } : null;
}

/** JSON with object keys sorted, so key order doesn't change a call's identity. */
function stableJson(value: unknown): string {
  return (
    JSON.stringify(value, (_key, inner: unknown) => {
      if (inner === null || typeof inner !== "object" || Array.isArray(inner)) return inner;
      return Object.fromEntries(Object.entries(inner).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
    }) ?? "undefined"
  );
}

const cap = (text: string, max: number): string => (text.length <= max ? text : `${text.slice(0, max)}…`);

/** One history message as transcript lines for the model check. */
function transcriptLines(message: HistoryMessage): string[] {
  return message.content.flatMap((part: ContentPart): string[] => {
    switch (part.type) {
      case "text":
        return [`[${message.role}] ${cap(part.text, 1000)}`];
      case "tool-call":
        return [`[tool call] ${part.name} ${cap(stableJson(part.args), 500)}`];
      case "tool-result":
        return [`[tool result${part.isError ? ", error" : ""}] ${cap(part.output, 300)}`];
      case "reasoning":
        return [];
      case "reference":
        return [`[${message.role}] (attached ${part.label})`];
      case "image":
        return [`[${message.role}] (attached image ${part.name})`];
      default: {
        const _exhaustive: never = part;
        return _exhaustive;
      }
    }
  });
}

const hasToolCall = (message: HistoryMessage): boolean => message.role === "assistant" && message.content.some((part) => part.type === "tool-call");
const hasToolResult = (message: HistoryMessage): boolean => message.role === "user" && message.content.some((part) => part.type === "tool-result");

/**
 * Service for detecting and preventing infinite loops in AI responses.
 * Monitors tool call repetitions and content sentence repetitions. One per turn.
 */
export class LoopDetector {
  readonly #config: LoopDetectionConfig;
  readonly #runner: LoopCheckRunner | undefined;
  readonly #history: () => readonly HistoryMessage[];
  readonly #onDetected: ((result: LoopFound) => void) | undefined;
  readonly #onModelCheck: ((event: ModelCheckEvent) => void) | undefined;
  #userPrompt = "";

  // Tool call tracking
  #toolCallHistory: string[] = [];

  // Content streaming tracking
  #streamContentHistory = "";
  #contentStats = new Map<string, number[]>();
  #lastContentIndex = 0;
  #loopDetected = false;
  #detectedCount = 0;
  #lastLoop: LoopFound | undefined;
  #inCodeBlock = false;

  // Model check tracking
  #turnsInCurrentPrompt = 0;
  #llmCheckInterval: number;
  #lastCheckTurn = 0;

  #disabled = false;

  constructor(options: {
    readonly config?: Partial<LoopDetectionConfig>;
    readonly runner?: LoopCheckRunner;
    /** The turn's history so far, for the model check. */
    readonly history?: () => readonly HistoryMessage[];
    readonly userPrompt?: string;
    readonly onDetected?: (result: LoopFound) => void;
    readonly onModelCheck?: (event: ModelCheckEvent) => void;
  } = {}) {
    this.#config = { ...DEFAULT_LOOP_DETECTION, ...options.config };
    this.#runner = options.runner;
    this.#history = options.history ?? (() => []);
    this.#userPrompt = options.userPrompt ?? "";
    this.#onDetected = options.onDetected;
    this.#onModelCheck = options.onModelCheck;
    this.#llmCheckInterval = this.#config.modelCheckInterval;
  }

  /** Turns loop detection off for the rest of the turn. */
  disable(): void {
    this.#disabled = true;
  }

  #getToolCallKey(toolCall: { readonly name: string; readonly args: unknown }): string {
    return createHash("sha256").update(`${toolCall.name}:${stableJson(toolCall.args)}`).digest("hex");
  }

  #current(): LoopDetectionResult {
    return this.#lastLoop ? { ...this.#lastLoop, count: this.#detectedCount } : NO_LOOP;
  }

  #found(type: LoopType, detail: string, tool: string | null, confirmedBy: LoopCheckPass | null): LoopDetectionResult {
    this.#loopDetected = true;
    this.#detectedCount++;
    const result = { count: this.#detectedCount, type, detail, tool, confirmedBy };
    this.#lastLoop = result;
    this.#onDetected?.(result);
    return result;
  }

  /** A tool call the model asked for. */
  addToolCall(toolCall: { readonly name: string; readonly args: unknown }): LoopDetectionResult {
    if (this.#disabled) return NO_LOOP;
    if (this.#loopDetected) return this.#current();
    // content chanting only happens in one single stream, reset if there is a tool call in between
    this.#resetContentTracking();
    if (this.#config.toolCallRepeats <= 0 || !this.#checkToolCallLoop(toolCall)) return NO_LOOP;
    return this.#found("tool_cycle", `Repeated tool call: ${toolCall.name} with arguments ${cap(stableJson(toolCall.args), 500)}`, toolCall.name, null);
  }

  /** A piece of streamed text. */
  addContent(content: string): LoopDetectionResult {
    if (this.#disabled) return NO_LOOP;
    if (this.#loopDetected) return this.#current();
    if (this.#config.contentRepeats <= 0 || !this.#checkContentLoop(content)) return NO_LOOP;
    const size = this.#config.contentChunkSize;
    const excerpt = this.#streamContentHistory.substring(Math.max(0, this.#lastContentIndex - 20), this.#lastContentIndex + size).trim();
    return this.#found("repeated_text", `Repeating content detected: "${excerpt}..."`, null, null);
  }

  /**
   * Signals the start of a model call. Once enough have passed, it runs the model check every
   * `interval` calls; the interval adapts to the last check's confidence.
   */
  async turnStarted(signal: AbortSignal): Promise<LoopDetectionResult> {
    if (this.#disabled) return NO_LOOP;
    if (this.#loopDetected) return this.#current();
    this.#turnsInCurrentPrompt++;
    if (!this.#config.modelCheck || !this.#runner) return NO_LOOP;
    if (this.#turnsInCurrentPrompt >= this.#config.modelCheckAfter && this.#turnsInCurrentPrompt - this.#lastCheckTurn >= this.#llmCheckInterval) {
      this.#lastCheckTurn = this.#turnsInCurrentPrompt;
      const { isLoop, analysis, confirmedBy } = await this.#checkForLoopWithLLM(this.#runner, signal);
      if (isLoop) return this.#found("model_check", analysis, null, confirmedBy);
    }
    return NO_LOOP;
  }

  #checkToolCallLoop(toolCall: { readonly name: string; readonly args: unknown }): boolean {
    const key = this.#getToolCallKey(toolCall);
    this.#toolCallHistory.push(key);
    const R = this.#config.toolCallRepeats;
    const maxK = this.#config.maxCycleLength;
    const maxRequiredLength = maxK * R;
    if (this.#toolCallHistory.length > maxRequiredLength) this.#toolCallHistory = this.#toolCallHistory.slice(-maxRequiredLength);
    const n = this.#toolCallHistory.length;
    // Check for repeating patterns of cycle length k from 1 to maxK
    for (let k = 1; k <= maxK; k++) {
      const requiredLength = k * R;
      if (n < requiredLength) continue;
      const cycle = this.#toolCallHistory.slice(-k);
      let isPatternMatch = true;
      for (let i = 0; i < requiredLength; i++) {
        const actualKey = this.#toolCallHistory[n - (requiredLength - i)];
        if (actualKey !== cycle[i % k]) {
          isPatternMatch = false;
          break;
        }
      }
      if (isPatternMatch) return true;
    }
    return false;
  }

  /**
   * Detects content loops by analyzing streaming text for repetitive patterns: new content is
   * appended to the history (cut to its maximum length), and fixed-size chunks are hashed; a
   * chunk that appears often within a short distance is a loop. Code blocks are skipped, since
   * repetitive code isn't a loop.
   */
  #checkContentLoop(content: string): boolean {
    // Different content elements can often contain repetitive syntax that is not indicative of a loop.
    // To avoid false positives, reset tracking when we encounter a different content type.
    const numFences = (content.match(/```/g) ?? []).length;
    const hasTable = /(^|\n)\s*(\|.*\||[|+-]{3,})/.test(content);
    const hasListItem = /(^|\n)\s*[*-+]\s/.test(content) || /(^|\n)\s*\d+\.\s/.test(content);
    const hasHeading = /(^|\n)#+\s/.test(content);
    const hasBlockquote = /(^|\n)>\s/.test(content);
    const isDivider = /^[+-_=*\u2500-\u257F]+$/.test(content);
    if (numFences || hasTable || hasListItem || hasHeading || hasBlockquote || isDivider) this.#resetContentTracking();

    const wasInCodeBlock = this.#inCodeBlock;
    this.#inCodeBlock = numFences % 2 === 0 ? this.#inCodeBlock : !this.#inCodeBlock;
    if (wasInCodeBlock || this.#inCodeBlock || isDivider) return false;

    this.#streamContentHistory += content;
    this.#truncateAndUpdate();
    return this.#analyzeContentChunksForLoop();
  }

  /** Cuts the content history to its maximum length, moving every stored index with it. */
  #truncateAndUpdate(): void {
    if (this.#streamContentHistory.length <= this.#config.maxHistoryLength) return;
    const truncationAmount = this.#streamContentHistory.length - this.#config.maxHistoryLength;
    this.#streamContentHistory = this.#streamContentHistory.slice(truncationAmount);
    this.#lastContentIndex = Math.max(0, this.#lastContentIndex - truncationAmount);
    for (const [hash, oldIndices] of this.#contentStats.entries()) {
      const adjustedIndices = oldIndices.map((index) => index - truncationAmount).filter((index) => index >= 0);
      if (adjustedIndices.length > 0) this.#contentStats.set(hash, adjustedIndices);
      else this.#contentStats.delete(hash);
    }
  }

  /** Slides a fixed-size window over the new content, hashing each chunk. */
  #analyzeContentChunksForLoop(): boolean {
    const size = this.#config.contentChunkSize;
    while (this.#lastContentIndex + size <= this.#streamContentHistory.length) {
      const currentChunk = this.#streamContentHistory.substring(this.#lastContentIndex, this.#lastContentIndex + size);
      const chunkHash = createHash("sha256").update(currentChunk).digest("hex");
      if (this.#isLoopDetectedForChunk(currentChunk, chunkHash)) return true;
      this.#lastContentIndex++;
    }
    return false;
  }

  /**
   * A chunk is a loop when it appears `contentRepeats` times within a small average distance
   * (at most 5 chunk sizes), and the text between its occurrences is mostly the same (a list
   * with a shared prefix has distinct periods).
   */
  #isLoopDetectedForChunk(chunk: string, hash: string): boolean {
    const existingIndices = this.#contentStats.get(hash);
    if (!existingIndices) {
      this.#contentStats.set(hash, [this.#lastContentIndex]);
      return false;
    }
    const first = existingIndices[0];
    if (first === undefined || !this.#isActualContentMatch(chunk, first)) return false;
    existingIndices.push(this.#lastContentIndex);
    const threshold = this.#config.contentRepeats;
    if (existingIndices.length < threshold) return false;

    const recentIndices = existingIndices.slice(-threshold);
    const totalDistance = (recentIndices.at(-1) ?? 0) - (recentIndices[0] ?? 0);
    const averageDistance = totalDistance / (threshold - 1);
    const maxAllowedDistance = this.#config.contentChunkSize * 5;
    if (averageDistance > maxAllowedDistance) return false;

    // For a true loop, the text between occurrences of the chunk (the period) is highly repetitive.
    const periods = new Set<string>();
    for (let i = 0; i < recentIndices.length - 1; i++) {
      periods.add(this.#streamContentHistory.substring(recentIndices[i] ?? 0, recentIndices[i + 1] ?? 0));
    }
    // A true loop has a small number of unique periods (usually 1, sometimes 2 or 3).
    return periods.size <= Math.floor(threshold / 2);
  }

  /** Two chunks with the same hash must also have the same text (no hash-collision false positives). */
  #isActualContentMatch(currentChunk: string, originalIndex: number): boolean {
    return this.#streamContentHistory.substring(originalIndex, originalIndex + this.#config.contentChunkSize) === currentChunk;
  }

  /** Drops dangling tool calls from the end and leading tool results from the start. */
  #trimRecentHistory(history: HistoryMessage[]): HistoryMessage[] {
    for (let last = history.at(-1); last !== undefined && hasToolCall(last); last = history.at(-1)) history.pop();
    for (let first = history[0]; first !== undefined && hasToolResult(first); first = history[0]) history.shift();
    return history;
  }

  /** The model check's messages: the original request, the recent history as a transcript, and the task. */
  checkMessages(): HistoryMessage[] {
    const recent = this.#trimRecentHistory(this.#history().slice(-this.#config.modelCheckHistory));
    const transcript = recent.flatMap(transcriptLines).join("\n");
    const request = this.#userPrompt ? `<original_user_request>\n${this.#userPrompt}\n</original_user_request>\n\n` : "";
    return [{ role: "user", content: [{ type: "text", text: `${request}Recent conversation history:\n${transcript}\n\n${LOOP_CHECK_TASK_PROMPT}` }] }];
  }

  async #checkForLoopWithLLM(runner: LoopCheckRunner, signal: AbortSignal): Promise<{ isLoop: boolean; analysis: string; confirmedBy: LoopCheckPass | null }> {
    const messages = this.checkMessages();
    const threshold = this.#config.modelCheckConfidence;
    const first = await this.#queryLoopDetectionModel(runner, "check", messages, signal);
    if (first.kind !== "answered") return { isLoop: false, analysis: "", confirmedBy: null };
    if (first.confidence < threshold) {
      this.#onModelCheck?.({ checkConfidence: first.confidence, confirmConfidence: -1 });
      this.#updateCheckInterval(first.confidence);
      return { isLoop: false, analysis: "", confirmedBy: null };
    }
    // Double check with the other model.
    const second = await this.#queryLoopDetectionModel(runner, "confirm", messages, signal);
    if (second.kind === "unavailable") return { isLoop: true, analysis: first.analysis, confirmedBy: "check" };
    const confirmConfidence = second.kind === "answered" ? second.confidence : 0;
    this.#onModelCheck?.({ checkConfidence: first.confidence, confirmConfidence });
    if (second.kind === "answered") {
      if (second.confidence >= threshold) return { isLoop: true, analysis: second.analysis, confirmedBy: "confirm" };
      this.#updateCheckInterval(second.confidence);
    }
    return { isLoop: false, analysis: "", confirmedBy: null };
  }

  async #queryLoopDetectionModel(
    runner: LoopCheckRunner,
    pass: LoopCheckPass,
    messages: readonly HistoryMessage[],
    signal: AbortSignal,
  ): Promise<{ readonly kind: "answered"; readonly confidence: number; readonly analysis: string } | { readonly kind: "unavailable" } | { readonly kind: "failed" }> {
    let reply: LoopCheckReply;
    try {
      reply = await runner({ pass, system: LOOP_DETECTION_SYSTEM_PROMPT, messages, signal });
    } catch {
      return { kind: "failed" };
    }
    if (reply.kind !== "replied") return reply.kind === "unavailable" ? { kind: "unavailable" } : { kind: "failed" };
    const verdict = parseLoopVerdict(reply.text);
    return verdict ? { kind: "answered", ...verdict } : { kind: "failed" };
  }

  #updateCheckInterval(confidence: number): void {
    const { modelCheckMinInterval: min, modelCheckMaxInterval: max } = this.#config;
    this.#llmCheckInterval = Math.round(min + (max - min) * (1 - confidence));
  }

  /** Resets all loop detection state, for a new prompt. */
  reset(userPrompt?: string): void {
    this.#userPrompt = userPrompt ?? "";
    this.#toolCallHistory = [];
    this.#resetContentTracking();
    this.#turnsInCurrentPrompt = 0;
    this.#llmCheckInterval = this.#config.modelCheckInterval;
    this.#lastCheckTurn = 0;
    this.#loopDetected = false;
    this.#detectedCount = 0;
    this.#lastLoop = undefined;
  }

  /**
   * Clears the loop-detected flag so the turn can go on after its warning. The count stays,
   * so the next loop found is count 2.
   */
  clearDetection(): void {
    this.#loopDetected = false;
  }

  #resetContentTracking(): void {
    this.#streamContentHistory = "";
    this.#contentStats.clear();
    this.#lastContentIndex = 0;
  }
}
