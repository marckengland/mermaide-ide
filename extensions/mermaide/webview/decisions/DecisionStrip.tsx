import { useEffect, useRef, useState } from "react";
import { DecisionFeedbackResponse, type DecisionWithFeedback } from "@mermaide/protocol";
import type { HostChannel } from "../shared/host.ts";
import { t } from "../shared/l10n.ts";

export function DecisionStrip({ host, sessionId, turnId, messageId, records }: {
  readonly host: HostChannel; readonly sessionId: string; readonly turnId: string; readonly messageId: string;
  readonly records: readonly DecisionWithFeedback[];
}) {
  const owned = records.filter(row => row.sessionId === sessionId && row.turnId === turnId && row.messageId === messageId);
  return <>{owned.map(row => <DecisionDetails key={`${sessionId}:${messageId}:${row.id}`} host={host} record={row} />)}</>;
}

export function DecisionDetails({ host, record, onChanged }: {
  readonly host: HostChannel; readonly record: DecisionWithFeedback; readonly onChanged?: () => void;
}) {
  return <details className="decision-details">
    <summary>{t("Decision details")} · {record.point} · {record.prediction ? Object.entries(record.prediction).map(([id, answer]) => `${id}: ${String(answer.value)} (${Math.round(answer.confidence * 100)}%)`).join(", ") : t("No prediction")} · {record.mode} · {t("{0} ms", record.latencyMs)}</summary>
    <p>{t("Backend: {0}; model: {1}", record.backend, record.model ?? t("Unavailable"))}</p>
    <p>{t("Fallback reason: {0}", record.reason ?? t("None"))} · {record.acted ? t("Advice applied") : t("Deterministic fallback retained")}</p>
    <p className="hint">{record.state}</p>
    {Object.entries(record.questions).map(([id, question]) => <QuestionFeedback key={`${record.id}:${id}`} host={host} record={record} questionId={id} onChanged={onChanged} />)}
    {!record.prediction ? <p>{t("No prediction was available.")}</p> : null}
  </details>;
}

function QuestionFeedback({ host, record, questionId, onChanged }: {
  readonly host: HostChannel; readonly record: DecisionWithFeedback; readonly questionId: string; readonly onChanged: (() => void) | undefined;
}) {
  const initial = record.feedback.find(f => f.questionId === questionId && f.source === "user");
  const [feedback, setFeedback] = useState(initial);
  const [label, setLabel] = useState(initial?.correctLabel ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const live = useRef(true);
  useEffect(() => { live.current = true; return () => { live.current = false; }; }, []);
  useEffect(() => { setFeedback(initial); setLabel(initial?.correctLabel ?? ""); }, [initial]);
  const question = record.questions[questionId]!;
  const prediction = record.prediction?.[questionId];
  const evidence = record.provenance[questionId];
  const labels = question.type === "yesno" ? ["true", "false"] : question.type === "choice" ? Object.keys(question.criteria) : question.criteria.map((_, index) => String(index));
  const save = async (verdict: boolean | null, correctLabel?: string) => {
    if (busy) return;
    setBusy(true); setError(undefined);
    try {
      const result = await host.call("postDecisionFeedback", { params: { id: record.id }, body: {
        sessionId: record.sessionId, messageId: record.messageId, questionId, verdict,
        ...(correctLabel ? { correctLabel } : {}), expectedRevision: feedback?.revision ?? 0,
      } }, DecisionFeedbackResponse);
      if (!live.current) return;
      if (result.ok) { setFeedback(result.value.feedback); onChanged?.(); }
      else setError(result.error.message);
    } catch { if (live.current) setError(t("Feedback could not be saved. Reload before retrying.")); }
    finally { if (live.current) setBusy(false); }
  };
  return <fieldset className="decision-question">
    <legend>{questionId}</legend>
    <p>{prediction ? t("Prediction: {0}; confidence: {1}%", String(prediction.value), Math.round(prediction.confidence * 100)) : t("No prediction")}</p>
    <p>{t("Effective answer: {0}; fallback: {1}", String(record.effective[questionId]), String(record.fallback[questionId]))}</p>
    {record.questionReasons?.[questionId] ? <p>{t("Question fallback reason: {0}", record.questionReasons[questionId]!)}</p> : null}
    {evidence ? <p>{t("Probability evidence: {0}; {1}", evidence.source, evidence.calibration)}{evidence.calibration === "temperature" ? t("; temperature {0}, {1} training and {2} held-out labels", evidence.temperature ?? 1, evidence.trainCount ?? 0, evidence.validationCount ?? 0) : ""}</p> : null}
    {prediction ? <ul aria-label={t("Probabilities")}>{Object.entries(prediction.probabilities).map(([name, probability]) => <li key={name}>{name}: {(probability * 100).toFixed(1)}%</li>)}</ul> : null}
    <div className="actions">
      <button type="button" disabled={busy || !prediction} aria-pressed={feedback?.verdict === true} onClick={() => void save(true)}>{t("Right")}</button>
      <button type="button" disabled={busy || !prediction} aria-pressed={feedback?.verdict === false} onClick={() => void save(false)}>{t("Wrong")}</button>
    </div>
    <label>{t("Correct class (optional)")}<select value={label} disabled={busy || !prediction} onChange={event => setLabel(event.target.value)}>
      <option value="">{t("Unknown")}</option>{labels.map(name => <option key={name} value={name}>{name}</option>)}
    </select></label>
    <button type="button" disabled={busy || !prediction || !label} onClick={() => void save(feedback?.verdict ?? null, label)}>{t("Save class label")}</button>
    <p className="hint">{t("A wrong vote does not identify the correct class. Labels do not authorize actions.")}</p>
    {error ? <p role="alert">{error}</p> : null}
  </fieldset>;
}
