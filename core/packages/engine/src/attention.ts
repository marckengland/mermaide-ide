// Attention cards (R2.12, design: "Attention cards"): the agent's questions, permission asks,
// Supervised reviews, budget pauses, and hook asks share one model. A card is stored before it's
// announced, answered once (its id is single use), and every answer and cancellation goes out as
// one `mermaide.attention` event, so every surface clears it at the same time.
import {
  AnswerAttentionRequest,
  BUDGET_OPTIONS,
  err,
  HOOK_OPTIONS,
  ok,
  PERMISSION_OPTIONS,
  PERMISSION_REMEMBER_OPTIONS,
  REVIEW_OPTIONS,
  TASK_OPTIONS,
  type Attention,
  type AttentionAnswer,
  type AttentionDetail,
  type AttentionOption,
  type PermissionRuleSuggestion,
  type Result,
  type SessionId,
  type TurnId,
} from "@mermaide/protocol";
import { z } from "zod";
import type { EngineError } from "./errors.ts";
import type { Tool } from "./turn/tools.ts";

export const QUESTION_TOOL_NAME = "question";
const MAX_QUESTION_OPTIONS = 8;

/** What the model passes to the `question` tool. */
export const QuestionArgs = z
  .object({
    question: z.string().trim().min(1).max(2000),
    options: z
      .array(z.object({ label: z.string().trim().min(1).max(200), description: z.string().trim().max(500).optional() }))
      .max(MAX_QUESTION_OPTIONS)
      .default([]),
    /** Whether the user may type an answer instead of picking an option. Always true without options. */
    allowText: z.boolean().default(true),
  })
  .strict();
export type QuestionArgs = z.output<typeof QuestionArgs>;

/**
 * The `question` tool: the agent asks the user and waits for the answer (R2.12). The engine turns
 * each call into an attention card and uses the answer as the call's result, so `run` never runs.
 */
export const questionTool: Tool = {
  name: QUESTION_TOOL_NAME,
  description:
    "Ask the user a question and wait for the answer. Use it when you need a decision or a fact only the user has, and offer the likely answers as options. Don't use it to ask permission for a tool call; the IDE asks for that itself.",
  inputSchema: {
    type: "object",
    properties: {
      question: { type: "string", description: "The question, in one or two sentences." },
      options: {
        type: "array",
        maxItems: MAX_QUESTION_OPTIONS,
        description: "The likely answers, shown as buttons.",
        items: { type: "object", properties: { label: { type: "string" }, description: { type: "string" } }, required: ["label"], additionalProperties: false },
      },
      allowText: { type: "boolean", description: "Whether the user may type their own answer (default true)." },
    },
    required: ["question"],
    additionalProperties: false,
  },
  effect: "read-only",
  timeoutMs: 1_000,
  asks: "question",
  run: () => Promise.resolve({ output: "The question tool is answered by the user, not run.", isError: true }),
};

/** A card's fields before it has an id, a time, or a status. */
export type CardDraft = Pick<Attention, "sessionId" | "turnId" | "summary" | "options" | "allowText"> &
  ({ readonly kind: "question"; readonly detail: AttentionDetail<"question"> } | { readonly kind: "permission"; readonly detail: AttentionDetail<"permission"> } | { readonly kind: "review"; readonly detail: AttentionDetail<"review"> } | { readonly kind: "budget"; readonly detail: AttentionDetail<"budget"> } | { readonly kind: "hook"; readonly detail: AttentionDetail<"hook"> } | { readonly kind: "task"; readonly detail: AttentionDetail<"task"> } | { readonly kind: "bugfix"; readonly detail: AttentionDetail<"bugfix"> });

/** English labels for the fixed options. The IDE shows its own translated label for each id. */
const LABELS: Record<string, string> = {
  allow: "Allow",
  deny: "Deny",
  always_workspace: "Always allow in this workspace",
  always_user: "Always allow everywhere",
  approve: "Approve changes",
  reject: "Reject changes",
  raise: "Raise the limit",
  allow_once: "Allow this call",
  cheaper: "Switch to a cheaper role",
  stop: "Stop",
  retry: "Run the task again",
  dismiss: "Leave it failed",
};
const fixed = (ids: readonly string[]): AttentionOption[] => ids.map((id) => ({ id, label: LABELS[id] ?? id }));

/** What raised a card, so the same ask is raised once (the `source` column). */
export const attentionSource = {
  approval: (approvalId: string) => `approval:${approvalId}`,
  question: (toolCallId: string) => `question:${toolCallId}`,
  review: (turnId: string) => `review:${turnId}`,
};

const clip = (text: string, max: number): string => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

export function questionCard(input: { readonly sessionId: SessionId; readonly turnId: TurnId; readonly toolCallId: string; readonly args: QuestionArgs }): CardDraft {
  const { question, options } = input.args;
  return {
    kind: "question",
    sessionId: input.sessionId,
    turnId: input.turnId,
    summary: clip(question, 2000),
    options: options.map((option, index) => ({ id: `o${index + 1}`, label: option.label, ...(option.description ? { description: option.description } : {}) })),
    allowText: input.args.allowText || options.length === 0,
    detail: { toolCallId: input.toolCallId, question },
  };
}

/**
 * A permission ask. With rules to save, it also offers "Always allow" for the workspace or for
 * the user (R10.2); the card carries the rules, so the IDE shows them before they're written.
 */
export function permissionCard(input: {
  readonly sessionId: SessionId;
  readonly turnId: TurnId;
  readonly approvalId: AttentionDetail<"permission">["approvalId"];
  readonly toolCallId: string;
  readonly toolName: string;
  readonly args: unknown;
  readonly reason?: string | null;
  readonly rules?: readonly PermissionRuleSuggestion[];
  /** The PreToolUse hook that asked. Its card has no "Always allow": there's no policy rule to save. */
  readonly hook?: string;
}): CardDraft {
  const rules = input.hook === undefined ? (input.rules ?? []) : [];
  const reason = input.reason ? clip(input.reason, 2000) : null;
  const hook = input.hook === undefined ? undefined : clip(input.hook, 200);
  return {
    kind: "permission",
    sessionId: input.sessionId,
    turnId: input.turnId,
    summary: clip(`${hook === undefined ? "" : `The hook "${hook}" asks: `}The agent wants to run ${input.toolName}.${reason ? ` ${reason}` : ""}`, 2000),
    options: fixed(rules.length > 0 ? [...PERMISSION_OPTIONS, ...PERMISSION_REMEMBER_OPTIONS] : PERMISSION_OPTIONS),
    allowText: false,
    detail: {
      approvalId: input.approvalId,
      toolCallId: input.toolCallId,
      toolName: input.toolName,
      args: input.args ?? null,
      ...(reason ? { reason } : {}),
      ...(rules.length > 0 ? { rules: rules.slice(0, 20).map((rule) => ({ ...rule })) } : {}),
      ...(hook === undefined ? {} : { hook }),
    },
  };
}

/**
 * A permission ask outside a tool call (task 5.5: a command of a spec task's verifier). No turn
 * waits on it: whoever asked waits on the card (`whenResolved`) and withdraws it when they stop
 * waiting. It has a single-use approval id like any permission card, and "Always allow" when the
 * policy has rules that would settle it.
 */
export interface AskPermission {
  readonly sessionId: SessionId;
  /** What the policy was asked about, as the tool it'd be (`shell`). */
  readonly toolName: string;
  /** What runs: shown to the user as it is (the exact command, its directory). */
  readonly args: unknown;
  /** What it's for, in English: the card's first line. */
  readonly purpose: string;
  /** Why the policy asks. */
  readonly reason?: string | null;
  readonly rules?: readonly PermissionRuleSuggestion[];
}

export function detachedPermissionCard(input: AskPermission & { readonly approvalId: AttentionDetail<"permission">["approvalId"] }): CardDraft {
  const rules = input.rules ?? [];
  const reason = input.reason ? clip(input.reason, 2000) : null;
  const purpose = clip(input.purpose, 500);
  return {
    kind: "permission",
    sessionId: input.sessionId,
    turnId: null,
    summary: clip(`${purpose}${reason ? ` ${reason}` : ""}`, 2000),
    options: fixed(rules.length > 0 ? [...PERMISSION_OPTIONS, ...PERMISSION_REMEMBER_OPTIONS] : PERMISSION_OPTIONS),
    allowText: false,
    detail: {
      approvalId: input.approvalId,
      toolCallId: null,
      toolName: input.toolName,
      args: input.args ?? null,
      purpose,
      ...(reason ? { reason } : {}),
      ...(rules.length > 0 ? { rules: rules.slice(0, 20).map((rule) => ({ ...rule })) } : {}),
    },
  };
}

/** A Supervised turn's review. Reject is offered only when the Core can undo the changes. */
export function reviewCard(input: { readonly sessionId: SessionId; readonly turnId: TurnId; readonly files: readonly string[]; readonly canReject: boolean }): CardDraft {
  const count = input.files.length;
  return {
    kind: "review",
    sessionId: input.sessionId,
    turnId: input.turnId,
    summary: `Review the agent's changes to ${count} ${count === 1 ? "file" : "files"}.`,
    options: fixed(input.canReject ? REVIEW_OPTIONS : REVIEW_OPTIONS.filter((id) => id !== "reject")),
    allowText: false,
    detail: { files: [...input.files] },
  };
}

/** A card another part of the Core raises: a budget pause (task 13.2), a hook's "ask" (task 4.5), a spec task that failed (task 5.5), or a Bug Fix run that didn't hold up (task 5.6). */
export type RaiseAttention =
  | { readonly kind: "question"; readonly sessionId: SessionId; readonly turnId?: TurnId | null; readonly source: string; readonly summary: string; readonly options: readonly AttentionOption[]; readonly detail: { readonly toolCallId: null; readonly question: string } }
  | { readonly kind: "budget"; readonly sessionId: SessionId; readonly turnId?: TurnId | null; readonly source: string; readonly summary: string; readonly allowText?: boolean; readonly detail: AttentionDetail<"budget"> }
  | { readonly kind: "hook"; readonly sessionId: SessionId; readonly turnId?: TurnId | null; readonly source: string; readonly summary: string; readonly detail: AttentionDetail<"hook"> }
  | { readonly kind: "task"; readonly sessionId: SessionId; readonly turnId?: TurnId | null; readonly source: string; readonly summary: string; readonly detail: AttentionDetail<"task"> }
  | { readonly kind: "bugfix"; readonly sessionId: SessionId; readonly turnId?: TurnId | null; readonly source: string; readonly summary: string; readonly detail: AttentionDetail<"bugfix"> };

export function raisedCard(input: RaiseAttention): CardDraft {
  const base = { sessionId: input.sessionId, turnId: input.turnId ?? null, summary: clip(input.summary, 2000), allowText: false };
  switch (input.kind) {
    case "question":
      return { ...base, kind: "question", options: input.options.slice(0, 8).map(option => ({ ...option })), detail: input.detail };
    case "budget":
      return { ...base, kind: "budget", allowText: input.allowText ?? false, options: fixed(BUDGET_OPTIONS), detail: input.detail };
    case "hook":
      return { ...base, kind: "hook", options: fixed(HOOK_OPTIONS), detail: input.detail };
    case "task":
      return { ...base, kind: "task", options: fixed(TASK_OPTIONS), detail: input.detail };
    case "bugfix":
      return { ...base, kind: "bugfix", options: fixed(TASK_OPTIONS), detail: input.detail };
    default: {
      const _exhaustive: never = input;
      return _exhaustive;
    }
  }
}

/** Parse and check an answer against the card: a known option, text only where it's allowed. */
export function parseAnswer(card: Attention, input: unknown): Result<AttentionAnswer, EngineError> {
  const parsed = AnswerAttentionRequest.safeParse(input ?? {});
  if (!parsed.success) return err({ kind: "invalid_input", message: parsed.error.issues.map((issue) => `${issue.path.join(".") || "body"}: ${issue.message}`).join("; ") });
  const { optionId, text } = parsed.data;
  if (optionId !== undefined && !card.options.some((option) => option.id === optionId)) {
    return err({ kind: "invalid_input", message: `optionId: this card's options are ${card.options.map((option) => option.id).join(", ") || "none"}` });
  }
  if (card.kind === "budget" && card.allowText) {
    if (optionId === "raise" && (text === undefined || !/^(?:0|[1-9][0-9]*)(?:[.][0-9]{1,9})?$/.test(text) || Number(text) > 1_000_000)) return err({ kind: "invalid_input", message: "text: enter the new USD limit (0 to 1000000, up to nine decimal places)" });
    if (optionId !== "raise" && text !== undefined) return err({ kind: "invalid_input", message: "text: only Raise limit takes a USD amount" });
  }
  if (text !== undefined && !card.allowText) return err({ kind: "invalid_input", message: "text: this card takes one of its options, not a typed answer" });
  if (optionId === undefined && card.kind !== "question") return err({ kind: "invalid_input", message: "optionId: pick one of the card's options" });
  return ok({ optionId: optionId ?? null, text: text ?? null });
}

export const sameAnswer = (a: AttentionAnswer | null, b: AttentionAnswer): boolean => a !== null && a.optionId === b.optionId && a.text === b.text;

/** The `question` call's result, as the model reads it. */
export function questionResult(card: Attention, answer: AttentionAnswer): string {
  const picked = card.options.find((option) => option.id === answer.optionId);
  if (picked && answer.text) return `The user chose "${picked.label}" and added: ${answer.text}`;
  if (picked) return `The user chose "${picked.label}".`;
  return `The user answered: ${answer.text ?? ""}`;
}

/**
 * Undoes a Supervised turn's changes when the user rejects them (R2.3). `ChangeReview`
 * (review/changes.ts) implements it with the turn's checkpoint; hunks decided one by one finish
 * the review through `TurnEngine.hunksDecided`. Without one, the review card offers only Approve.
 */
export interface ReviewGate {
  reject(input: { readonly sessionId: SessionId; readonly turnId: TurnId; readonly files: readonly string[] }): Promise<Result<void, EngineError>>;
  /** The turn's changes were approved (or accepted by the next message); called right after, before any later turn runs. */
  approved?(input: { readonly sessionId: SessionId; readonly turnId: TurnId }): void;
}
