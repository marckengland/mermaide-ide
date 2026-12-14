import { useState } from "react";
import { t } from "../shared/l10n.ts";
import type { GoalEntry } from "./goal.ts";

export function GoalStatus({ entry, onStop }: { readonly entry: GoalEntry; readonly onStop: () => Promise<string | null> }) {
  const [stopping, setStopping] = useState(false), [error, setError] = useState<string>();
  if (entry.kind === "none" || entry.kind === "loading") return null;
  if (entry.kind === "unavailable") return <p className="goal-status-unavailable">{t("Goal status unavailable")}</p>;
  if (entry.kind !== "ready") return null;
  const goal = entry.goal;
  const labels = { running: t("Goal running"), waiting: t("Goal waiting for your decision"), evaluating: t("Checking goal progress"), met: t("Goal met"), stopped: t("Goal stopped"), blocked: t("Goal needs your attention"), limit: t("Goal reached its turn limit") };
  const active = goal.status === "running" || goal.status === "waiting" || goal.status === "evaluating";
  return <section className="goal-status" aria-label={t("Session goal")}>
    <div className="goal-status-heading"><strong role="status">{labels[goal.status]}</strong><span>{t("{0} / 30 turns", goal.turns)}</span></div>
    <p className="goal-objective">{goal.objective.slice(0, 1000)}{goal.objective.length > 1000 ? "…" : ""}</p>
    <p>{goal.reason}</p>
    {active ? <button className="button secondary" disabled={stopping} onClick={() => {
      setStopping(true); setError(undefined);
      void onStop().then((failure) => setError(failure ?? undefined), () => setError(t("The goal could not be stopped. Try again."))).finally(() => setStopping(false));
    }}>{stopping ? t("Stopping goal…") : t("Stop goal")}</button> : null}
    {error ? <p role="alert">{error}</p> : null}
  </section>;
}
