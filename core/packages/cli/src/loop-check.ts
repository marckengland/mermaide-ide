import { DECISION_STEP, COMPACTION_STEP, LOOP_CHECK_STEP, TITLE_STEP, type LoopCheckPass, type LoopCheckReply, type LoopGuardConfig, type ModelClient, type ModelRequest } from "@mermaide/engine";
import { HOOK_DRAFT_STEP } from "@mermaide/hooks";
import { SPEC_ANALYSIS_STEP } from "@mermaide/specs";

/**
 * The role a call's usage is recorded under in telemetry, from its step. Every call goes through
 * the default role until the router (task 7.2) picks roles; session titles (step 0, R2.11), the
 * loop check's first pass (step -1, R2.7), hook drafts (step -3, task 4.6), and spec staleness
 * analyses (step -4, task 5.3) are the `cheap` role's. The loop check's confirm pass (step -2)
 * runs on the turn's own model. Steps below 1 are side calls, which cache health leaves out.
 */
export function usageRole(step: number | undefined): "cheap" | "default" | "summarize" | "review" {
  if (step === -9 || step === -11) return "review";
  if (step === COMPACTION_STEP) return "summarize";
  return step === DECISION_STEP || step === TITLE_STEP || step === LOOP_CHECK_STEP || step === HOOK_DRAFT_STEP || step === SPEC_ANALYSIS_STEP || step === -6 || step === -7 || step === -8 ? "cheap" : "default";
}

/**
 * Which models the periodic loop check (R2.7) may use for each pass:
 * - `check` is the `cheap` role; `confirm` is the turn's own model (its pinned model, else the
 *   default role).
 * - A session pinned to a local model, and local-only mode, keep both passes on local models.
 * - When no local `cheap` model is left, the check uses the confirm chain, and the confirm pass
 *   is skipped (asking the same model twice adds nothing).
 * An empty chain means the pass is unavailable.
 */
export function loopCheckChains(input: {
  readonly turnModel: string | null;
  readonly cheap: readonly string[];
  readonly defaults: readonly string[];
  readonly localOnly: boolean;
  readonly isLocal: (id: string) => boolean;
}): Record<LoopCheckPass, string[]> {
  const keepLocal = input.localOnly || (input.turnModel !== null && input.isLocal(input.turnModel));
  const allowed = (ids: readonly string[]) => (keepLocal ? ids.filter(input.isLocal) : [...ids]);
  const confirm = allowed(input.turnModel === null ? input.defaults : [input.turnModel]);
  const check = allowed(input.cheap);
  return check.length > 0 ? { check, confirm } : { check: confirm, confirm: [] };
}

const positiveInt = (value: string | undefined): number | undefined => {
  if (value === undefined || !/^\d+$/.test(value.trim())) return undefined;
  const parsed = Number(value.trim());
  return Number.isSafeInteger(parsed) ? parsed : undefined;
};
const off = (value: string | undefined): boolean => value === "0" || value === "false";

/**
 * Loop guard settings from the environment (the IDE sets these from `mermaide.agent.loopGuards.*`):
 * MERMAIDE_LOOP_GUARDS=0 turns every guard off, MERMAIDE_LOOP_MODEL_CHECK=0 the model check.
 * MERMAIDE_LOOP_READ_ONLY_LIMIT, MERMAIDE_LOOP_TOOL_REPEATS, and MERMAIDE_LOOP_TEXT_REPEATS set
 * the thresholds (0 turns that guard off). Anything unset or malformed keeps the default.
 */
export function loopGuardsFromEnv(env: NodeJS.ProcessEnv): Partial<LoopGuardConfig> {
  const readOnlyLimit = positiveInt(env.MERMAIDE_LOOP_READ_ONLY_LIMIT);
  const toolCallRepeats = positiveInt(env.MERMAIDE_LOOP_TOOL_REPEATS);
  const textRepeats = positiveInt(env.MERMAIDE_LOOP_TEXT_REPEATS);
  return {
    ...(off(env.MERMAIDE_LOOP_GUARDS) ? { enabled: false } : {}),
    ...(off(env.MERMAIDE_LOOP_MODEL_CHECK) ? { modelCheck: false } : {}),
    ...(readOnlyLimit === undefined ? {} : { readOnlyLimit }),
    // A cycle must repeat at least twice to be one.
    ...(toolCallRepeats === undefined ? {} : { toolCallRepeats: toolCallRepeats === 1 ? 2 : toolCallRepeats }),
    ...(textRepeats === undefined ? {} : { textRepeats: textRepeats === 1 ? 2 : textRepeats }),
  };
}

/** How long one loop-check call may take before it counts as failed. */
export const LOOP_CHECK_TIMEOUT_MS = 30_000;

/** Run one loop-check call and collect its text. No tools, and a timeout of its own. */
export async function runLoopCheck(model: ModelClient, request: ModelRequest, signal: AbortSignal): Promise<LoopCheckReply> {
  let text = "";
  try {
    for await (const event of model.stream(request, AbortSignal.any([signal, AbortSignal.timeout(LOOP_CHECK_TIMEOUT_MS)]))) {
      if (event.type === "text-delta") text += event.text;
      else if (event.type === "error") return { kind: "failed", message: event.error.message };
      else if (event.type === "finish") break;
    }
  } catch (error) {
    return { kind: "failed", message: error instanceof Error ? error.message : String(error) };
  }
  return { kind: "replied", text };
}
