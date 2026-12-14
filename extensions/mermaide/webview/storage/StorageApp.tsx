import { useCallback, useEffect, useRef, useState } from "react";
import { z } from "zod";
import { RetentionPolicy, StorageReport, type WebviewCommand } from "@mermaide/protocol";
import type { HostChannel } from "../shared/host.ts";
import { t } from "../shared/l10n.ts";

const labels = { sessions: "sessions", telemetry: "telemetry", snapshots: "snapshots", tool_output: "stored tool output", code_graph: "code graph", docs_cache: "docs cache", agents: "installed agents" } as const;
const bytes = (value: number | null) => value === null ? t("Unavailable") : value < 1024 ? t("{0} bytes", value) : value < 1024 ** 2 ? t("{0} KiB", (value / 1024).toFixed(1)) : t("{0} MiB", (value / 1024 ** 2).toFixed(1));
export function StorageApp({ host }: { readonly host: HostChannel }) {
  const [report, setReport] = useState<z.infer<typeof StorageReport>>(), [error, setError] = useState<string>(), [loading, setLoading] = useState(false);
  const generation = useRef(0);
  const [available, setAvailable] = useState(true);
  const [notice, setNotice] = useState<string>();
  const renderedGeneration = generation.current;
  const load = useCallback(async () => {
    const mine = ++generation.current; setLoading(true); setError(undefined); setNotice(undefined);
    try { const result = await host.call("getStorage", {}, StorageReport); if (mine !== generation.current) return; if (result.ok) setReport(result.value); else setError(result.error.message); }
    catch { if (mine === generation.current) setError(t("Storage could not be loaded.")); }
    finally { if (mine === generation.current) setLoading(false); }
  }, [host]);
  useEffect(() => {
    void load(); const stops = [host.onReset(() => { setReport(undefined); void load(); }), host.onStatus(state => { setAvailable(state.kind === "healthy"); if (state.kind === "healthy") void load(); })];
    return () => { generation.current++; stops.forEach(stop => stop()); };
  }, [host, load]);
  return <main className="storage-page" aria-busy={loading}>
    <header><h1>{t("Storage")}</h1><button type="button" disabled={loading || !available} onClick={() => void load()}>{t("Reload")}</button></header>
    <p>{t("Review retained data before removing it. Native dialogs choose backup locations and show the exact cleanup plan.")}</p>
    <div className="storage-actions"><button type="button" disabled={loading || !available} onClick={() => host.command("mermaide.storage.export")}>{t("Export backup")}</button><button type="button" disabled={loading || !available} onClick={() => host.command("mermaide.storage.import")}>{t("Import backup")}</button></div>
    {error ? <p role="alert">{error}</p> : null}{notice ? <p role="status">{notice}</p> : null}
    {report ? <>
      <section aria-label={t("Disk usage")}><h2>{t("Disk usage")}</h2>
        <p>{t("Allocated file space: {0}. Shared files count once; directory space and shared filesystem extents are not apportioned.", bytes(report.summary.totalBytes))}</p>
        {report.summary.allocation === "logical-estimate" ? <p>{t("This platform reports logical estimates instead of allocated blocks.")}</p> : null}
        <table><caption>{t("Usage by category")}</caption><thead><tr><th scope="col">{t("Category")}</th><th scope="col">{t("Space")}</th><th scope="col">{t("Files")}</th><th scope="col">{t("Action")}</th></tr></thead><tbody>
          {report.summary.categories.map(row => <tr key={row.category}><th scope="row">{t(labels[row.category])}</th><td>{row.status === "unavailable" ? t("Unavailable") : bytes(row.bytes)}</td><td>{row.files}</td><td><button type="button" disabled={loading || !available || row.status !== "ready"} onClick={() => host.command(`mermaide.storage.clean.${row.category}` as WebviewCommand)}>{t("Clean {0}", t(labels[row.category]))}</button></td></tr>)}
        </tbody></table>
        <p>{t("Protected configuration, runtime data and recovery copies: {0}.", bytes(report.summary.other.bytes))}</p>
        <p>{t("Keeping a recovery copy uses disk space. Only actual net space reclaimed is reported after cleanup. Financial facts, rollups, pinned sessions and active records remain protected.")}</p>
      </section>
      <RetentionForm key={report.retention.revision} host={host} policy={report.retention} disabled={loading || !available} onSaved={policy => { if (renderedGeneration !== generation.current) return; setReport(current => current ? { ...current, retention: policy } : current); setNotice(t("Retention saved. No retained data was deleted.")); }} />
    </> : null}
  </main>;
}

function RetentionForm({ host, policy, onSaved, disabled }: { readonly disabled: boolean; readonly host: HostChannel; readonly policy: z.infer<typeof RetentionPolicy>; readonly onSaved: (policy: z.infer<typeof RetentionPolicy>) => void }) {
  const [draft, setDraft] = useState({ sessions: policy.sessionsDays?.toString() ?? "", telemetry: policy.telemetryDays?.toString() ?? "", count: String(policy.snapshots.count), snapshots: policy.snapshots.days?.toString() ?? "", size: String(policy.snapshots.maxBytes / 1024 ** 2), output: policy.toolOutputDays?.toString() ?? "", docs: policy.docsCacheDays?.toString() ?? "" });
  const [saving, setSaving] = useState(false), [error, setError] = useState<string>();
  const fields = [["sessions", "Session age in days"], ["telemetry", "Telemetry age in days"], ["count", "Snapshot count per workspace"], ["snapshots", "Snapshot age in days"], ["size", "Snapshot maximum size in MiB"], ["output", "Tool output age in days"], ["docs", "Docs cache age since last use in days"]] as const;
  const save = async () => {
    setSaving(true); setError(undefined);
    const age = (value: string) => value === "" ? null : Number(value);
    try {
      const patch = { sessionsDays: age(draft.sessions), telemetryDays: age(draft.telemetry), snapshots: { count: draft.count === "" ? NaN : Number(draft.count), days: age(draft.snapshots), maxBytes: draft.size === "" ? NaN : Math.round(Number(draft.size) * 1024 ** 2) }, toolOutputDays: age(draft.output), docsCacheDays: age(draft.docs) };
      RetentionPolicy.parse({ version: 1, revision: policy.revision, ...patch });
      const result = await host.call("putRetention", { body: { expectedRevision: policy.revision, patch } }, RetentionPolicy);
      if (result.ok) { onSaved(result.value); } else setError(result.error.message);
    } catch { setError(t("Retention could not be saved. Check the limits and reload if the policy changed.")); }
    finally { setSaving(false); }
  };
  return <section aria-label={t("Retention settings")}><h2>{t("Retention settings")}</h2>
    <p>{t("Leave an age blank to keep data indefinitely. Saving limits does not delete retained data; use Clean and review the plan to apply them. Telemetry cleanup expires raw details while exact accounting stays available.")}</p>
    <form onSubmit={event => { event.preventDefault(); void save(); }}><fieldset disabled={saving || disabled}><legend>{t("Retention limits")}</legend>
      {fields.map(([key, label]) => <label key={key}>{t(label)}<input type="number" min="0" step={key === "size" ? "any" : "1"} value={draft[key]} onChange={event => setDraft(current => ({ ...current, [key]: event.target.value }))} /></label>)}
      <button type="submit">{t("Save retention")}</button>
    </fieldset></form>
    {error ? <p role="alert">{error}</p> : null}
  </section>;
}
