import type { RoutingDecision } from "@mermaide/protocol";
import { t } from "../shared/l10n.ts";

const cost = (value: number) => value > 0 && value < 0.000001 ? "<$0.000001" : "$" + value.toFixed(6);
export function RoutingDetails({ decisions }: { readonly decisions: readonly RoutingDecision[] }) {
  if (decisions.length === 0) return null;
  return <details className="routing-details" onKeyDown={(event) => { if (event.key === "Escape") { event.currentTarget.open = false; event.currentTarget.querySelector("summary")?.focus(); event.stopPropagation(); } }}>
    <summary>{t("Model details")}</summary>
    <ol>{decisions.map((decision) => <li key={decision.id}>
      <p>{t("Step {0}: {1}", decision.step, decision.model)} · {decision.role} · <code>{decision.reason}</code></p>
      <p className="hint">{decision.estimatedCost === null ? t("Estimated cost unknown") : decision.taskClass ? t("Estimated call cost: {0}", cost(decision.estimatedCost)) : t("Estimated uncached cost: {0}", cost(decision.estimatedCost))}</p>
      {decision.taskClass ? <p className="hint">{decision.taskClass}{decision.expectedSuccess === undefined ? "" : " · " + t("Estimated success: {0}%", Math.round(decision.expectedSuccess * 100))}</p> : null}
      {decision.alternatives.length > 0 ? <ul aria-label={t("Alternatives considered")}>{decision.alternatives.map((alternative) => <li key={alternative.model}><code>{alternative.model}</code> · {alternative.available ? t("Available") : t("Unavailable")}{alternative.estimatedCost === null ? "" : " · " + cost(alternative.estimatedCost)}</li>)}</ul> : null}
    </li>)}</ol>
  </details>;
}
