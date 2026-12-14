import { BudgetReport, BudgetScope, PutBudgetRequest, PutBudgetResponse, SessionList, SpecList, type BudgetStatus } from "@mermaide/protocol";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import type { HostChannel } from "../shared/host.ts";
import { t } from "../shared/l10n.ts";

const money = (value: number) => new Intl.NumberFormat(undefined, { style: "currency", currency: "USD", minimumFractionDigits: 2, maximumFractionDigits: 9 }).format(value);
const scopeName = (scope: BudgetStatus["scope"]) => ({ day: t("Day"), month: t("Month"), session: t("Session"), spec: t("Spec") })[scope];

export function BudgetControls({ host }: { readonly host: HostChannel }) {
  const [open, setOpen] = useState(false);
  return <details className="budget-controls" onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>{t("Budgets")}</summary>
    {open ? <BudgetPanel host={host} /> : null}
  </details>;
}

function BudgetPanel({ host }: { readonly host: HostChannel }) {
  const id = useId();
  const [limits, setLimits] = useState<BudgetStatus[]>([]);
  const [sessions, setSessions] = useState<SessionList["sessions"]>([]);
  const [specs, setSpecs] = useState<SpecList["specs"]>([]);
  const [loading, setLoading] = useState(true), [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null), [notice, setNotice] = useState<string | null>(null);
  const [scope, setScope] = useState<BudgetStatus["scope"]>("day");
  const [reference, setReference] = useState(""), [amount, setAmount] = useState(""), [timezone, setTimezone] = useState("");
  const [enabled, setEnabled] = useState(true), [editing, setEditing] = useState<BudgetStatus | null>(null);
  const generation = useRef(0);
  const load = useCallback(async () => {
    const mine = ++generation.current;
    setLoading(true);
    const [report, listedSessions, listedSpecs] = await Promise.all([
      host.call("getBudgets", {}, BudgetReport), host.call("listSessions", {}, SessionList), host.call("listSpecs", {}, SpecList),
    ]);
    if (mine !== generation.current) return;
    if (report.ok) { setLimits(report.value.limits); setError(null); }
    else setError(t("Budgets could not be loaded: {0}", report.error.message));
    if (listedSessions.ok) setSessions(listedSessions.value.sessions);
    if (listedSpecs.ok) setSpecs(listedSpecs.value.specs);
    setLoading(false);
  }, [host]);
  useEffect(() => {
    void load();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const refresh = () => { clearTimeout(timer); timer = setTimeout(() => void load(), 400); };
    const stops = [host.subscribe(["model.usage", "budget.warning"], refresh), host.onReset(refresh), host.onStatus(state => { if (state.kind === "healthy") refresh(); })];
    return () => { generation.current++; clearTimeout(timer); for (const stop of stops) stop(); };
  }, [host, load]);
  const reset = () => { setEditing(null); setScope("day"); setReference(""); setAmount(""); setTimezone(""); setEnabled(true); };
  const edit = (limit: BudgetStatus) => {
    setEditing(limit); setScope(limit.scope); setReference(limit.scopeRef ?? ""); setAmount(String(limit.limitUsd)); setTimezone(limit.timezone); setEnabled(limit.enabled); setNotice(null);
  };
  const save = async () => {
    if (busy) return;
    const parsed = PutBudgetRequest.safeParse({
      ...(editing ? { id: editing.id, expectedRevision: editing.revision } : {}),
      scope, ...(scope === "session" || scope === "spec" ? { scopeRef: reference } : {}),
      limitUsd: amount.trim() === "" ? Number.NaN : Number(amount), ...(timezone.trim() ? { timezone: timezone.trim() } : {}), enabled,
    });
    if (!parsed.success) { setError(t("Choose a scope, a valid timezone, and a USD limit between 0 and 1000000.")); return; }
    setBusy(true); setError(null); setNotice(null);
    const result = await host.call("putBudget", { body: parsed.data }, PutBudgetResponse);
    if (result.ok) { reset(); setNotice(t("Budget saved")); await load(); }
    else setError(t("Budget could not be saved: {0}", result.error.message));
    setBusy(false);
  };
  const choices = scope === "session" ? sessions.map(session => ({ value: session.id, label: session.title })) : specs.map(spec => ({ value: spec.root + "/" + spec.id, label: spec.id + " (" + spec.root + ")" }));
  const targetName = (limit: BudgetStatus) => limit.scope === "session" ? sessions.find(session => session.id === limit.scopeRef)?.title ?? limit.scopeRef : limit.scopeRef;
  return <section aria-label={t("Spending limits")} aria-busy={loading || busy}>
    <h2>{t("Spending limits")}</h2>
    <p>{t("Day and month limits are shared across your Mermaide workspaces.")}</p>
    <p className="hint">{t("Unresolved calls keep funds reserved. A reservation is not a provider bill.")}</p>
    {error ? <p role="alert" className="error">{error}</p> : null}
    <p role="status">{notice}</p>
    <button type="button" disabled={loading || busy} onClick={() => { reset(); void load(); }}>{t("Reload budgets")}</button>
    {limits.length ? <div className="table-wrap"><table>
      <caption>{t("Configured spending limits")}</caption>
      <thead><tr><th scope="col">{t("Scope")}</th><th scope="col">{t("Limit")}</th><th scope="col">{t("Known spend")}</th><th scope="col">{t("Reserved")}</th><th scope="col">{t("Unresolved calls")}</th><th scope="col">{t("Actions")}</th></tr></thead>
      <tbody>{limits.map(limit => <tr key={limit.id}>
        <th scope="row">{scopeName(limit.scope)} {targetName(limit)} {limit.scope === "day" || limit.scope === "month" ? limit.period + " (" + limit.timezone + ")" : ""}{limit.enabled ? "" : " " + t("(disabled)")}</th>
        <td>{money(limit.limitUsd)}</td><td>{money(limit.spentUsd)}</td><td>{money(limit.reservedUsd)}</td><td>{limit.unresolvedCalls}</td>
        <td><button type="button" disabled={busy} onClick={() => edit(limit)}>{t("Edit")}</button>{limit.breaches ? <span>{t("Recorded cost exceeded a reservation.")}</span> : null}</td>
      </tr>)}</tbody>
    </table></div> : !loading ? <p className="hint">{t("No spending limits are configured.")}</p> : null}
    <form className="budget-form" onSubmit={event => { event.preventDefault(); void save(); }}>
      <h3>{editing ? t("Edit budget") : t("New budget")}</h3>
      <label htmlFor={id + "-scope"}>{t("Budget scope")}</label>
      <select id={id + "-scope"} value={scope} disabled={busy || editing !== null} onChange={event => { const parsed = BudgetScope.safeParse(event.target.value); if (parsed.success) { setScope(parsed.data); setReference(""); } }}>
        {BudgetScope.options.map(value => <option key={value} value={value}>{scopeName(value)}</option>)}
      </select>
      {scope === "session" || scope === "spec" ? <>
        <label htmlFor={id + "-reference"}>{scope === "session" ? t("Session") : t("Spec")}</label>
        <select id={id + "-reference"} value={reference} disabled={busy || editing !== null} required onChange={event => setReference(event.target.value)}>
          <option value="">{t("Choose a target")}</option>
          {editing && !choices.some(choice => choice.value === reference) ? <option value={reference}>{reference}</option> : null}
          {choices.map(choice => <option key={choice.value} value={choice.value}>{choice.label}</option>)}
        </select>
      </> : null}
      <label htmlFor={id + "-amount"}>{t("Limit (USD)")}</label>
      <input id={id + "-amount"} value={amount} inputMode="decimal" required maxLength={20} disabled={busy} onChange={event => setAmount(event.target.value)} />
      <label htmlFor={id + "-zone"}>{t("Calendar timezone")}</label>
      <input id={id + "-zone"} value={timezone} placeholder={t("Core's local timezone")} maxLength={100} disabled={busy || editing !== null} onChange={event => setTimezone(event.target.value)} />
      <label className="budget-enabled"><input type="checkbox" checked={enabled} disabled={busy} onChange={event => setEnabled(event.target.checked)} />{t("Enable this limit")}</label>
      <div className="row-actions"><button type="submit" disabled={busy || loading}>{t("Save budget")}</button>{editing ? <button type="button" disabled={busy} onClick={reset}>{t("Cancel edit")}</button> : null}</div>
    </form>
  </section>;
}
