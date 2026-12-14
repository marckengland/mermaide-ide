import type { PromptContext, PromptSlot } from "@mermaide/protocol";
import type { FocusEvent, KeyboardEvent } from "react";
import { t } from "../shared/l10n.ts";
import type { SessionContext } from "./context.ts";

const number = (value: number) => value.toLocaleString();

function overhead(context: PromptContext): { label: string; tokens: number }[] {
  const total = (slots: readonly PromptSlot[]) => context.sections.filter((section) => slots.includes(section.slot)).reduce((sum, section) => sum + section.tokens, 0);
  return [
    { label: t("Steering"), tokens: total(["steering-always", "steering-index", "steering-turn"]) },
    { label: t("AGENTS.md"), tokens: total(["agents-md"]) },
    { label: t("Memory"), tokens: total(["memory"]) },
    { label: t("Skill descriptions"), tokens: total(["skill-index"]) },
    { label: t("Active skills"), tokens: total(["skill-active"]) },
    { label: t("Other prompt sections"), tokens: total(["agent", "rules", "pearl-index"]) },
  ];
}

function closeOnBlur(event: FocusEvent<HTMLDetailsElement>): void {
  if (!event.currentTarget.contains(event.relatedTarget)) event.currentTarget.open = false;
}

function closeOnEscape(event: KeyboardEvent<HTMLDetailsElement>): void {
  if (event.key !== "Escape") return;
  event.preventDefault();
  event.stopPropagation();
  event.currentTarget.open = false;
  event.currentTarget.querySelector("summary")?.focus();
}

const disclosure = { onBlur: closeOnBlur, onKeyDown: closeOnEscape };

export function ContextGauge({ entry }: { readonly entry: SessionContext }) {
  if (entry.kind !== "ready") return <details className="context-gauge" {...disclosure}><summary>{entry.kind === "loading" ? t("Loading context…") : t("Context unavailable")}</summary><div className="context-gauge-details"><p>{entry.kind === "loading" ? t("Waiting for the latest context estimate.") : t("Context information will refresh when the session changes or the Core reconnects.")}</p></div></details>;
  const { context } = entry;
  const budget = context.budget;
  const percent = budget?.window ? Math.round(100 * budget.inputTokens / budget.window) : null;
  const nearLimit = budget?.thresholdTokens !== null && budget?.thresholdTokens !== undefined && budget.inputTokens + budget.expectedOutputTokens >= budget.thresholdTokens;
  const summary = !budget ? context.at === null ? t("Context estimate pending") : t("Context usage unavailable") : percent === null ? t("Context: ~{0} tokens, window unavailable", number(budget.inputTokens)) : t("Context: ~{0} / {1} tokens ({2}%)", number(budget.inputTokens), number(budget.window!), number(percent));
  return <details className="context-gauge" {...disclosure}>
    <summary>{summary}</summary>
    <div className="context-gauge-details">
      <h2>{t("Context usage (approx.)")}</h2>
      {budget ? <>
        {budget.window ? <meter min={0} max={budget.window} value={Math.min(budget.inputTokens, budget.window)} aria-label={t("Estimated input tokens against model context window")} /> : null}
        <dl>
          {budget.model ? <><dt>{t("Model")}</dt><dd>{budget.model}</dd></> : null}
          <dt>{t("Estimated input")}</dt><dd>{t("{0} tokens", number(budget.inputTokens))}</dd>
          <dt>{t("Context window")}</dt><dd>{budget.window === null ? t("Unknown") : t("{0} tokens", number(budget.window))}</dd>
          <dt>{t("Expected output reserve")}</dt><dd>{t("{0} tokens", number(budget.expectedOutputTokens))}</dd>
          <dt>{t("Compaction threshold")}</dt><dd>{budget.thresholdTokens === null ? t("Unknown") : t("{0} tokens including output reserve", number(budget.thresholdTokens))}</dd>
          {budget.providerInputTokens !== undefined && budget.providerInputTokens !== null ? <><dt>{t("Provider-reported input")}</dt><dd>{t("{0} tokens", number(budget.providerInputTokens))}</dd></> : null}
        </dl>
        {nearLimit ? <p className="notice">{t("Compaction threshold reached")}</p> : null}
      </> : <p>{t("Whole-request usage is unavailable. These counts describe system prompt overhead only.")}</p>}
      {context.memory?<section aria-label={t("Memory byte budget")}><p>{context.memory.enabled?t("Memory: {0} / {1} bytes; {2} entries",number(context.memory.usedBytes),number(context.memory.limitBytes),number(context.memory.entries)):t("Memory is disabled.")}</p>{context.memory.enabled&&context.memory.limitBytes>0?<meter min={0} max={context.memory.limitBytes} value={Math.min(context.memory.usedBytes,context.memory.limitBytes)} aria-label={t("Recalled memory bytes against the configured byte budget")}/>:null}</section>:null}
      <table><caption>{t("System prompt overhead (approx. tokens)")}</caption><thead><tr><th scope="col">{t("Layer")}</th><th scope="col">{t("Tokens")}</th></tr></thead><tbody>{overhead(context).map((row) => <tr key={row.label}><th scope="row">{row.label}</th><td>{number(row.tokens)}</td></tr>)}</tbody><tfoot><tr><th scope="row">{t("System prompt total")}</th><td>{number(context.totals.total)}</td></tr></tfoot></table>
      {context.sections.length ? <table><caption>{t("Prompt sections (approx. tokens)")}</caption><thead><tr><th scope="col">{t("Section")}</th><th scope="col">{t("Tokens")}</th></tr></thead><tbody>{context.sections.map((section) => <tr key={section.id}><th scope="row">{section.label}</th><td>{number(section.tokens)}</td></tr>)}</tbody></table> : null}
      <p className="hint">{t("Estimates include the whole request; the overhead breakdown covers system prompt sections only.")}</p>
      {context.problems.length ? <p>{t("{0} prompt sections could not be built.", context.problems.length)}</p> : null}
      {context.at ? <p className="hint">{t("Last request: {0}", context.at)}</p> : <p className="hint">{t("Preview before the first model call.")}</p>}
    </div>
  </details>;
}
