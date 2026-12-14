// The cost of the current task (for the chat header) and a cost receipt card (R15.4).
// Presentational: they take a store entry or a receipt, so the chat webview (task 3.1), the
// Usage panel, and tests render them the same way. Incomplete totals show as "≥", never as final.
import type { ReactNode } from "react";
import type { CostScope, Receipt } from "./cost.ts";
import type { CostEntry } from "./cost-store.ts";
import { formatPercent, formatTokens, formatUsd } from "./format.ts";
import { t } from "./l10n.ts";

function scopeLabel(scope: CostScope): string {
  switch (scope.kind) {
    case "session":
      return t("Session");
    case "task":
      return t("Task");
    case "spec":
      return t("Spec");
    default: {
      const _exhaustive: never = scope;
      return _exhaustive;
    }
  }
}

/** Why a total is a lower bound, or undefined when it's exact. */
export function incompleteNote(receipt: Receipt): string | undefined {
  const { incompleteCalls, unpricedCalls } = receipt.totals;
  if (incompleteCalls === 0) return undefined;
  if (unpricedCalls > 0) return t("{0} of {1} calls reported incomplete usage or have no price ({2} with no price at all), so this is a lower bound.", incompleteCalls, receipt.totals.calls, unpricedCalls);
  return t("{0} of {1} calls reported incomplete usage, so this is a lower bound.", incompleteCalls, receipt.totals.calls);
}

/** One line of text for a cost entry, and a longer description for its tooltip and screen readers. */
export function describeCost(entry: CostEntry | undefined, label: string): { readonly text: string; readonly description: string } {
  if (!entry || entry.kind === "loading") return { text: t("{0}: …", label), description: t("{0} cost: loading", label) };
  if (entry.kind === "failed") {
    const shown = entry.previous ? formatUsd(entry.previous.totals.costUsd.total, { lowerBound: entry.previous.totals.incompleteCalls > 0 }) : "—";
    return { text: t("{0}: {1}", label, shown), description: t("{0} cost couldn't be updated: {1}", label, entry.message) };
  }
  const { receipt } = entry;
  if (!receipt) return { text: t("{0}: {1}", label, formatUsd(0)), description: t("{0} cost: no model calls yet", label) };
  const cost = formatUsd(receipt.totals.costUsd.total, { lowerBound: receipt.totals.incompleteCalls > 0 });
  const note = incompleteNote(receipt);
  const description = t("{0} cost: {1} over {2} model calls", label, cost, receipt.totals.calls);
  return { text: t("{0}: {1}", label, cost), description: note ? `${description}. ${note}` : description };
}

/** The current task's cost, for the chat header. Updates in place without announcing each change. */
export function TaskCost({ entry, label = t("Task") }: { readonly entry: CostEntry | undefined; readonly label?: string }) {
  const { text, description } = describeCost(entry, label);
  const incomplete = entry?.kind === "ready" && (entry.receipt?.totals.incompleteCalls ?? 0) > 0;
  return (
    <span className={incomplete ? "task-cost incomplete" : "task-cost"} title={description} aria-label={description} aria-busy={!entry || entry.kind === "loading"}>
      {text}
    </span>
  );
}

function Line({ label, tokens, usd, incomplete }: { readonly label: string; readonly tokens: number; readonly usd: number; readonly incomplete: boolean }) {
  return (
    <tr>
      <th scope="row">{label}</th>
      <td>{formatTokens(tokens)}</td>
      <td>{formatUsd(usd, { lowerBound: incomplete })}</td>
    </tr>
  );
}

function duration(receipt: Receipt): string {
  const ms = Date.parse(receipt.lastAt) - Date.parse(receipt.firstAt);
  const minutes = Math.round(ms / 60_000);
  if (minutes < 1) return t("under a minute");
  if (minutes < 60) return t("{0} min", minutes);
  return t("{0} h {1} min", Math.floor(minutes / 60), minutes % 60);
}

/**
 * A cost receipt: the total, cache reads and writes as their own line items (R15.3), and the
 * models used. `title` names what completed, for example the task's text.
 */
/** `level`: the heading level that fits where the card is shown (h2 right under a page's h1). */
export function ReceiptCard({ receipt, title, actions, level = 3 }: { readonly receipt: Receipt; readonly title: string; readonly actions?: ReactNode; readonly level?: 2 | 3 }) {
  const Heading = level === 2 ? "h2" : "h3";
  const { totals } = receipt;
  const incomplete = totals.incompleteCalls > 0;
  const headingId = `receipt-${receipt.scope.kind}-${receipt.scope.id}`.replace(/[^A-Za-z0-9_-]/g, "_");
  const note = incompleteNote(receipt);
  return (
    <article className="receipt" aria-labelledby={headingId}>
      <Heading id={headingId}>
        {t("{0} receipt: {1}", scopeLabel(receipt.scope), title)}
      </Heading>
      <p className="receipt-total">
        <strong>{formatUsd(totals.costUsd.total, { lowerBound: incomplete })}</strong>{" "}
        <span className="hint">{t("{0} model calls over {1}, cache hit rate {2}", totals.calls, duration(receipt), formatPercent(totals.cacheHitRate))}</span>
      </p>
      {note ? <p className="hint">{note}</p> : null}
      <table>
        <caption className="visually-hidden">{t("Line items")}</caption>
        <thead>
          <tr>
            <th scope="col">{t("Item")}</th>
            <th scope="col">{t("Tokens")}</th>
            <th scope="col">{t("Cost")}</th>
          </tr>
        </thead>
        <tbody>
          <Line label={t("Input")} tokens={totals.tokens.input} usd={totals.costUsd.input} incomplete={incomplete} />
          <Line label={t("Cache read")} tokens={totals.tokens.cacheRead} usd={totals.costUsd.cacheRead} incomplete={incomplete} />
          <Line label={t("Cache write (5 min)")} tokens={totals.tokens.cacheWrite5m} usd={totals.costUsd.cacheWrite5m} incomplete={incomplete} />
          {totals.tokens.cacheWrite1h > 0 ? <Line label={t("Cache write (1 hour)")} tokens={totals.tokens.cacheWrite1h} usd={totals.costUsd.cacheWrite1h} incomplete={incomplete} /> : null}
          {/* Output tokens include reasoning; a model with its own reasoning rate bills that part separately. */}
          <Line label={t("Output")} tokens={totals.tokens.output} usd={totals.costUsd.output + totals.costUsd.reasoning} incomplete={incomplete} />
          {totals.tokens.reasoning > 0 ? (
            <tr className="hint">
              <th scope="row">{t("of which reasoning")}</th>
              <td>{formatTokens(totals.tokens.reasoning)}</td>
              <td>{totals.costUsd.reasoning > 0 ? formatUsd(totals.costUsd.reasoning, { lowerBound: incomplete }) : t("in output")}</td>
            </tr>
          ) : null}
        </tbody>
      </table>
      <table>
        <caption className="visually-hidden">{t("Models used")}</caption>
        <thead>
          <tr>
            <th scope="col">{t("Model")}</th>
            <th scope="col">{t("Calls")}</th>
            <th scope="col">{t("Cost")}</th>
          </tr>
        </thead>
        <tbody>
          {receipt.models.map((model) => (
            <tr key={model.model}>
              <th scope="row">{model.model}</th>
              <td>{model.calls}</td>
              <td>{formatUsd(model.usd, { lowerBound: model.incomplete })}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {actions ? <div className="row-actions">{actions}</div> : null}
    </article>
  );
}
