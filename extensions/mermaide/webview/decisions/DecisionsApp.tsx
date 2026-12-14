import { useCallback, useEffect, useRef, useState } from "react";
import { DecisionMetrics, DecisionPage, DecisionSettingsReport, PutDecisionSettingResponse, type DecisionMode, type DecisionSetting, type DecisionWithFeedback } from "@mermaide/protocol";
import type { HostChannel } from "../shared/host.ts";
import { t } from "../shared/l10n.ts";
import { DecisionDetails } from "./DecisionStrip.tsx";

export function DecisionsApp({ host }: { readonly host: HostChannel }) {
  const [settings, setSettings] = useState<DecisionSettingsReport>();
  const [metrics, setMetrics] = useState<DecisionMetrics>();
  const [records, setRecords] = useState<readonly DecisionWithFeedback[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string>();
  const generation = useRef(0);
  const load = useCallback(async () => {
    const mine = ++generation.current; setLoading(true); setError(undefined);
    try {
      const [s, m, r] = await Promise.all([
        host.call("getDecisionSettings", {}, DecisionSettingsReport),
        host.call("getDecisionMetrics", {}, DecisionMetrics),
        host.call("getDecisions", { query: { limit: 50 } }, DecisionPage),
      ]);
      if (mine !== generation.current) return;
      if (s.ok) setSettings(s.value);
      if (m.ok) setMetrics(m.value);
      if (r.ok) { setRecords(r.value.records); setCursor(r.value.nextCursor); }
      const failed = [s, m, r].find(result => !result.ok);
      if (failed && !failed.ok) setError(failed.error.message);
    } catch { if (mine === generation.current) setError(t("Decisions could not be loaded.")); }
    finally { if (mine === generation.current) setLoading(false); }
  }, [host]);
  useEffect(() => {
    void load();
    const stops = [host.onReset(() => { setSettings(undefined); setMetrics(undefined); setRecords([]); setCursor(null); void load(); }), host.subscribe(["decision.recorded"], () => void load())];
    return () => { generation.current++; stops.forEach(stop => stop()); };
  }, [host, load]);
  const more = async () => {
    if (!cursor || loading) return;
    const mine = generation.current; setLoading(true);
    try {
      const result = await host.call("getDecisions", { query: { limit: 50, cursor } }, DecisionPage);
      if (mine !== generation.current) return;
      if (result.ok) { setRecords(rows => [...rows, ...result.value.records.filter(row => !rows.some(old => old.id === row.id))]); setCursor(result.value.nextCursor); }
      else setError(result.error.message);
    } catch { if (mine === generation.current) setError(t("Older decisions could not be loaded.")); }
    finally { if (mine === generation.current) setLoading(false); }
  };
  return <main className="decisions-page" aria-busy={loading}>
    <header><h1>{t("Decisions")}</h1><button type="button" onClick={() => void load()} disabled={loading}>{t("Reload")}</button></header>
    <p>{t("All points start off. Shadow records advice and keeps the fallback. On applies eligible advice within existing safety rules.")}</p>
    <p className="hint">{t("Individual decision integrations are not connected in this build. Enabling a setting alone does not invoke a model.")}</p>
    {error ? <p role="alert">{error}</p> : null}
    <section aria-label={t("Decision points")}>
      <h2>{t("Decision points")}</h2>
      {settings?.points.map(point => {
        const setting = settings.settings.find(s => s.point === point.id);
        const metric = metrics?.points.find(m => m.point === point.id);
        return <section key={point.id} className="decision-point">
          <h3>{point.title}</h3><p>{point.data}</p><p>{t("Fallback: {0}", point.fallback)}</p>
          <p>{t("Input limit: {0} characters; threshold: {1} ({2}).", point.stateCap, point.threshold, point.statistic)}</p>
          {setting ? <PointSetting key={`${setting.point}:${setting.revision}`} host={host} setting={setting} shadowOnly={point.shadowOnly} onSaved={() => void load()} /> : null}
          {metric ? <>
            <p>{metric.accuracy === null ? t("Accuracy unavailable: {0} labeled", metric.labeled) : t("Accuracy: {0}% ({1} of {2} labeled)", Math.round(metric.accuracy * 100), metric.correct, metric.labeled)}</p>
            <p>{t("Fallback agreement: {0} of {1} predictions; {2} failed decisions.", metric.agreed, metric.predictedQuestions, metric.failed)}</p>
            <p>{t("Labels: {0} user, {1} automatic outcome, {2} class labels.", metric.userLabeled, metric.outcomeLabeled, metric.eligibleLabels)}</p>
            <p className="hint">{t("Temperature fitting needs at least 200 compatible class labels with a separate held-out set. Models, schemas, and probability sources are kept separate.")}</p>
            <div className="decision-histogram" role="img" aria-label={t("Confidence histogram: {0}", metric.confidenceHistogram.map(bin => `${Math.round(bin.from * 100)}–${Math.round(bin.to * 100)}%: ${bin.count}`).join(", "))}>
              {metric.confidenceHistogram.map(bin => <span key={bin.from}>{Math.round(bin.from * 100)}–{Math.round(bin.to * 100)}%<strong>{bin.count}</strong></span>)}
            </div>
          </> : null}
        </section>;
      })}
    </section>
    <section aria-label={t("Decision history")}><h2>{t("Decision history")}</h2>
      {!loading && !records.length ? <p>{t("No decisions recorded in this workspace.")}</p> : null}
      {records.map(row => <DecisionDetails key={`${row.id}:${JSON.stringify(row.feedback)}`} host={host} record={row} onChanged={() => void load()} />)}
      {cursor ? <button type="button" disabled={loading} onClick={() => void more()}>{t("Load older decisions")}</button> : null}
    </section>
  </main>;
}

function PointSetting({ host, setting, shadowOnly, onSaved }: {
  readonly host: HostChannel; readonly setting: DecisionSetting; readonly shadowOnly: boolean; readonly onSaved: () => void;
}) {
  const [mode, setMode] = useState<DecisionMode>(setting.mode);
  const [timeout, setTimeoutMs] = useState(String(setting.timeoutMs));
  const [busy, setBusy] = useState(false), [error, setError] = useState<string>();
  const live = useRef(true);
  useEffect(() => { live.current = true; return () => { live.current = false; }; }, []);
  const save = async () => {
    const ms = Number(timeout);
    if (!Number.isInteger(ms) || ms < 1 || ms > 10000) { setError(t("Use a whole-number deadline from 1 to 10000 ms.")); return; }
    setBusy(true); setError(undefined);
    try {
      const result = await host.call("putDecisionSettings", { body: { point: setting.point, mode, timeoutMs: ms, expectedRevision: setting.revision } }, PutDecisionSettingResponse);
      if (!live.current) return;
      if (result.ok) onSaved(); else setError(result.error.message);
    } catch { if (live.current) setError(t("The setting could not be saved. Reload before retrying.")); }
    finally { if (live.current) setBusy(false); }
  };
  return <fieldset aria-label={t("{0} settings", setting.point)} disabled={busy}>
    <legend>{t("Point settings")}</legend>
    <label>{t("Mode")}<select aria-label={t("Mode")} value={mode} onChange={event => setMode(event.target.value as DecisionMode)}><option value="off">{t("Off")}</option><option value="shadow">{t("Shadow")}</option>{!shadowOnly ? <option value="on">{t("On")}</option> : null}</select></label>
    <label>{t("Deadline (ms)")}<input type="number" min="1" max="10000" step="1" value={timeout} onChange={event => setTimeoutMs(event.target.value)} /></label>
    <button type="button" onClick={() => void save()}>{t("Save")}</button>
    <span>{t("Revision {0}", setting.revision)}</span>
    {shadowOnly ? <p>{t("This point supports off and shadow only.")}</p> : null}
    {error ? <p role="alert">{error}</p> : null}
  </fieldset>;
}
