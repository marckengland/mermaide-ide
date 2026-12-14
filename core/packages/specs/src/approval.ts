// Approval for a verifier command the permission policy asks about (task 5.5, R3.5, R10.2). It's
// the shell tool's approval flow without a tool call: a permission card with its own single-use
// approval id, the exact command and directory, the policy's reason, and "Always allow" when the
// policy has rules that would settle it. Only an explicit Allow (or Always allow) runs the
// command. Deny, no answer before the timeout, the card being withdrawn, or the Core closing (the
// IDE quit) refuse it, so the task is blocked and its card says why. Stopping the run withdraws
// the card and stops the verification. Nothing is ever approved on the user's behalf.
import { SessionId, type Attention, type AttentionId, type PermissionRuleSuggestion, type Result } from "@mermaide/protocol";
import type { VerifierApproval, VerifierAsk } from "./verifier.ts";

/** How long an ask waits for an answer, by default: then the task is blocked. */
export const DEFAULT_APPROVAL_TIMEOUT_MS = 15 * 60_000;

type HostError = { readonly kind: string; readonly message: string };

/** The engine's permission cards outside a tool call (`TurnEngine`: `askPermission`, `whenResolved`, `cancelAttention`). */
export interface ApprovalCards {
  askPermission(input: { readonly sessionId: SessionId; readonly toolName: string; readonly args: unknown; readonly purpose: string; readonly reason?: string | null; readonly rules?: readonly PermissionRuleSuggestion[] }): Result<Attention, HostError>;
  whenResolved(id: AttentionId, signal?: AbortSignal): Promise<Attention | undefined>;
  cancelAttention(id: AttentionId): Result<Attention, HostError>;
}

export interface CardApproverOptions {
  /** The engine's cards, or a getter (undefined while the engine isn't ready: the ask is refused). */
  readonly cards: ApprovalCards | (() => ApprovalCards | undefined);
  readonly timeoutMs?: number;
  /** Aborts when the Core is closing (the IDE quit): a waiting ask is refused, not stopped. */
  readonly closing?: AbortSignal;
}

const refused = (reason: string): VerifierApproval => ({ kind: "refused", reason });
const ALLOW = new Set(["allow", "always_workspace", "always_user"]);

/** The verifier's `approve`, through permission cards. */
export function cardApprover(options: CardApproverOptions): (ask: VerifierAsk, signal?: AbortSignal) => Promise<VerifierApproval> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_APPROVAL_TIMEOUT_MS;
  return async (ask, signal) => {
    if (signal?.aborted) return { kind: "stopped" };
    if (options.closing?.aborted) return refused("Mermaide is closing, so no one can approve it");
    const sessionId = SessionId.safeParse(ask.sessionId);
    if (!sessionId.success) return refused("it needs approval, and there's no session to ask in");
    const cards = typeof options.cards === "function" ? options.cards() : options.cards;
    if (!cards) return refused("it needs approval, and the engine isn't ready to ask");
    const raised = cards.askPermission({ sessionId: sessionId.data, toolName: "shell", args: { command: ask.command, cwd: ask.cwd }, purpose: purposeOf(ask), reason: ask.reason, rules: ask.alwaysAllow });
    if (!raised.ok) return refused(`the approval couldn't be shown (${raised.error.message})`);
    const id = raised.value.id;
    const timeout = AbortSignal.timeout(timeoutMs);
    try {
      const card = await cards.whenResolved(id, AbortSignal.any([timeout, ...(signal ? [signal] : []), ...(options.closing ? [options.closing] : [])]));
      if (card?.status === "answered") return ALLOW.has(card.answer?.optionId ?? "") ? { kind: "allowed" } : refused("the user denied it");
      if (card?.status === "cancelled") return refused("its approval was withdrawn before anyone answered");
      if (options.closing?.aborted) return refused("Mermaide closed before anyone answered its approval");
      if (signal?.aborted) return { kind: "stopped" };
      if (timeout.aborted) return refused(`no one answered its approval within ${duration(timeoutMs)}`);
      return refused("its approval card is gone");
    } finally {
      // Withdrawn once nobody waits (a no-op when it was answered).
      cards.cancelAttention(id);
    }
  };
}

/** The card's first line: which task, which check, the exact command. */
function purposeOf(ask: VerifierAsk): string {
  const who = ask.subject ?? (ask.task ? `Verifying task ${ask.task.id} of ${ask.task.spec}` : "Verifying a spec task");
  return `${who} runs its ${ask.check} check: \`${ask.command}\`.`;
}

function duration(ms: number): string {
  if (ms >= 60_000 && ms % 60_000 === 0) return `${ms / 60_000} ${ms === 60_000 ? "minute" : "minutes"}`;
  const seconds = Math.max(1, Math.round(ms / 1000));
  return `${seconds} ${seconds === 1 ? "second" : "seconds"}`;
}
