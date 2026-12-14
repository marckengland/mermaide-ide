import { randomUUID } from "node:crypto";
import type { Engine } from "@mermaide/engine";
import type { SessionId } from "@mermaide/protocol";
import type { BudgetDecision, BudgetPause } from "./budget-admission.ts";

export function budgetAttention(options: { readonly engine: () => Engine | undefined; readonly closing?: AbortSignal }): (context: BudgetPause, signal: AbortSignal) => Promise<BudgetDecision> {
  let auxiliarySession: SessionId | null = null;
  return async (context, signal) => {
    const active = options.engine();
    if (!active || signal.aborted || options.closing?.aborted) return { option: "stop" };
    let sessionId = context.request.sessionId;
    if (!active.getSession(sessionId).ok) {
      // Commands such as commit-message generation have no conversation. Their card
      // needs an owned session; this one stores metadata only, never the source prompt.
      if (auxiliarySession === null || !active.getSession(auxiliarySession).ok) {
        const created = active.createSession({ title: "Budget decision", mode: "supervised", agent: "plan" });
        if (!created.ok) throw new Error(created.error.message);
        auxiliarySession = created.value.id;
      }
      sessionId = auxiliarySession;
    }
    const turn = active.turns.get(context.request.turnId);
    const card = active.turns.raiseAttention({
      kind: "budget", sessionId,
      turnId: turn.ok && turn.value.sessionId === sessionId ? context.request.turnId : null,
      source: "budget:" + randomUUID(), summary: "This model call needs a budget decision. No request has been sent.",
      allowText: true,
      detail: { budgetId: context.limit.id, scope: context.limit.scope, limitUsd: context.limit.limitUsd, spentUsd: context.limit.spentUsd,
        projectedUsd: context.projectedUsd === null ? null : context.limit.spentUsd + context.limit.reservedUsd + context.projectedUsd,
        reservedUsd: context.limit.reservedUsd, reservationUsd: context.reservedUsd, unresolvedCalls: context.limit.unresolvedCalls, reason: context.reason,
        limits: context.limits.map(limit => ({ ...limit })) },
    });
    if (!card.ok) throw new Error(card.error.message);
    try {
      const answer = await active.turns.whenResolved(card.value.id, AbortSignal.any([signal, ...(options.closing ? [options.closing] : [])]));
      if (signal.aborted || options.closing?.aborted || answer?.status !== "answered") return { option: "stop" };
      const option = answer.answer?.optionId;
      if (option === "raise") return { option, limitUsd: Number(answer.answer?.text) };
      if (option === "allow_once" || option === "cheaper") return { option };
      return { option: "stop" };
    } finally {
      active.turns.cancelAttention(card.value.id);
    }
  };
}
