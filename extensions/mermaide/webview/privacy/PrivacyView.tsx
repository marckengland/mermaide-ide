// The Privacy page's markup (R24.2, R24.3): what the audit log covers, local-only mode with its
// allowlist, and the network activity from the egress audit log. Presentational: all data
// comes in as props, so it renders the same in tests as in the webview.
import type { EgressLogRecord, EgressSummaryRow, NetworkMode } from "@mermaide/protocol";
import { useState, type KeyboardEvent } from "react";
import { Button, ProgressRing } from "../shared/controls.tsx";
import { oneOf } from "../shared/events.ts";
import { formatBytes } from "../shared/format.ts";
import { t } from "../shared/l10n.ts";
import { OUTCOMES, outcomeLabel, parseHosts, PURPOSES, purposeFilterLabel, purposeLabel, RANGES, rangeLabel, type ActivityFilters } from "./model.ts";

export interface ActivityState {
  /** Newest first: the first page and every older page loaded after it. */
  readonly records: readonly EgressLogRecord[];
  readonly summary: readonly EgressSummaryRow[];
  readonly summaryComplete: boolean;
  readonly malformed: number;
  readonly nextCursor: number | null;
}

export interface PrivacyViewProps {
  readonly network: NetworkMode | undefined;
  readonly networkBusy: boolean;
  readonly networkStatus: string | undefined;
  readonly networkError: string | undefined;
  readonly filters: ActivityFilters;
  readonly activity: ActivityState | undefined;
  readonly loading: boolean;
  readonly error: string | undefined;
  readonly onLocalOnly: (on: boolean) => void;
  readonly onAllowHosts: (hosts: readonly string[]) => void;
  readonly onFilters: (patch: Partial<ActivityFilters>) => void;
  readonly onRefresh: () => void;
  readonly onLoadOlder: () => void;
}

const locale = (): string | undefined => (typeof document === "undefined" ? undefined : document.documentElement.lang || undefined);
function formatTime(at: string): string {
  const date = new Date(at);
  return Number.isNaN(date.getTime()) ? at : new Intl.DateTimeFormat(locale(), { dateStyle: "short", timeStyle: "medium" }).format(date);
}
const formatDuration = (ms: number): string => (ms < 1000 ? `${Math.round(ms)} ms` : `${new Intl.NumberFormat(locale(), { maximumFractionDigits: 1 }).format(ms / 1000)} s`);

/** What the audit log records and what it doesn't (design: "Privacy and egress"). */
function Scope() {
  return (
    <section aria-labelledby="scope-heading">
      <h2 id="scope-heading">{t("What the audit log records")}</h2>
      <ul className="scope">
        <li>{t("Every request the Agent Core sends leaves through its Egress service and is logged here: model providers, the model catalog, registries, web tools, remote MCP servers, and sandboxed commands (through the sandbox's proxy).")}</li>
        <li>{t("Each entry has the time, host, method, purpose, session, status, bytes sent and received, duration, and outcome, including requests that local-only mode blocked.")}</li>
        <li>{t("It never records request or response bodies, headers, paths, or query strings, so prompts, code, and keys aren't in it.")}</li>
        <li>{t("The Mermaide extension talks only to the Agent Core on this machine. Sign-in pages it opens load in your browser.")}</li>
        <li>
          <strong>{t("Not included:")}</strong> {t("requests made by Code-OSS itself (such as Open VSX and update checks) and by third-party extensions.")}
        </li>
        <li>{t("The log stays on this machine, in the Mermaide data folder (audit/egress.jsonl). Mermaide sends no telemetry unless you turn it on.")}</li>
      </ul>
    </section>
  );
}

function LocalOnly(props: Pick<PrivacyViewProps, "network" | "networkBusy" | "networkStatus" | "networkError" | "onLocalOnly" | "onAllowHosts">) {
  const [draft, setDraft] = useState("");
  const [invalid, setInvalid] = useState<readonly string[]>([]);
  const hosts = props.network?.allowHosts ?? [];
  const add = () => {
    const parsed = parseHosts(draft, hosts);
    setInvalid(parsed.invalid);
    if (parsed.invalid.length > 0) return;
    setDraft("");
    if (parsed.hosts.length > 0) props.onAllowHosts([...hosts, ...parsed.hosts]);
  };
  const disabled = props.networkBusy || !props.network;
  return (
    <section aria-labelledby="local-only-heading">
      <h2 id="local-only-heading">{t("Local-only mode")}</h2>
      <p className="hint" id="local-only-hint">
        {t("When it's on, the Agent Core only reaches this machine and the hosts listed below. Turns use local models (Ollama, LM Studio); web tools, the catalog refresh, and registries stop. It applies at once, and requests already open to other hosts are closed.")}
      </p>
      <label className="choice toggle">
        <input type="checkbox" id="local-only" checked={props.network?.localOnly ?? false} disabled={disabled} aria-describedby="local-only-hint" onChange={(event) => props.onLocalOnly(event.currentTarget.checked)} />
        {t("Only reach this machine and the allowed hosts")}
      </label>
      <h3 id="allow-heading">{t("Allowed hosts")}</h3>
      {hosts.length === 0 ? (
        <p className="hint">{t("None: in local-only mode only this machine is reachable.")}</p>
      ) : (
        <ul className="hosts" aria-labelledby="allow-heading">
          {hosts.map((host) => (
            <li key={host}>
              <code>{host}</code>
              <Button secondary disabled={disabled} aria-label={t("Remove {0}", host)} onClick={() => props.onAllowHosts(hosts.filter((entry) => entry !== host))}>
                {t("Remove")}
              </Button>
            </li>
          ))}
        </ul>
      )}
      <div className="field">
        <label htmlFor="allow-host">{t("Add hosts")}</label>
        <div className="row-actions start">
          <input
            type="text"
            id="allow-host"
            value={draft}
            disabled={disabled}
            spellCheck={false}
            aria-invalid={invalid.length > 0 ? true : undefined}
            aria-describedby={invalid.length > 0 ? "allow-host-hint allow-host-error" : "allow-host-hint"}
            onChange={(event) => setDraft(event.currentTarget.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter") {
                event.preventDefault();
                add();
              }
            }}
          />
          <Button secondary disabled={disabled} onClick={add}>
            {t("Add")}
          </Button>
        </div>
        <p className="hint" id="allow-host-hint">
          {t("A host name or address without a port, for example gpu.lan or 10.0.0.5. Separate several with commas.")}
        </p>
        {invalid.length > 0 ? (
          <p className="field-error" id="allow-host-error" role="alert">
            {t("These aren't host names or addresses: {0}", invalid.join(", "))}
          </p>
        ) : null}
      </div>
      <div aria-live="polite">
        {props.networkStatus ? <p className="hint">{props.networkStatus}</p> : null}
        {props.networkError ? (
          <div className="error" role="alert">
            {props.networkError}
          </div>
        ) : null}
      </div>
      <p className="hint">{t("Saved in this machine's settings as mermaide.network.localOnly and mermaide.network.localOnlyAllowHosts.")}</p>
    </section>
  );
}

function SummaryTable({ rows, complete }: { readonly rows: readonly EgressSummaryRow[]; readonly complete: boolean }) {
  return (
    <div className="table-wrap" tabIndex={0} role="region" aria-label={t("Requests per host")}>
      <table>
        <caption>{complete ? t("Requests per host and purpose in this range.") : t("Requests per host and purpose in the newest part of the log (it's too large to total here).")}</caption>
        <thead>
          <tr>
            <th scope="col">{t("Host")}</th>
            <th scope="col">{t("Purpose")}</th>
            <th scope="col">{t("Requests")}</th>
            <th scope="col">{t("Blocked")}</th>
            <th scope="col">{t("Failed")}</th>
            <th scope="col">{t("Sent")}</th>
            <th scope="col">{t("Received")}</th>
            <th scope="col">{t("Last seen")}</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr key={`${row.host} ${row.purpose}`}>
              <th scope="row" title={row.host}>
                {row.host}
              </th>
              <td className="text">{purposeLabel(row.purpose)}</td>
              <td>{row.requests}</td>
              <td>{row.blocked}</td>
              <td>{row.failed}</td>
              <td>{formatBytes(row.bytesOut)}</td>
              <td>{formatBytes(row.bytesIn)}</td>
              <td>{formatTime(row.lastAt)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function ActivityTable({ records }: { readonly records: readonly EgressLogRecord[] }) {
  return (
    <div className="table-wrap" tabIndex={0} role="region" aria-label={t("Requests")}>
      <table>
        <caption>{t("Each request, newest first.")}</caption>
        <thead>
          <tr>
            <th scope="col">{t("Time")}</th>
            <th scope="col">{t("Host")}</th>
            <th scope="col">{t("Purpose")}</th>
            <th scope="col">{t("Method")}</th>
            <th scope="col">{t("Status")}</th>
            <th scope="col">{t("Outcome")}</th>
            <th scope="col">{t("Sent")}</th>
            <th scope="col">{t("Received")}</th>
            <th scope="col">{t("Duration")}</th>
            <th scope="col">{t("Session")}</th>
          </tr>
        </thead>
        <tbody>
          {records.map((record, index) => (
            <tr key={`${record.at} ${index}`} className={record.outcome === "blocked" ? "blocked" : undefined}>
              <th scope="row">{formatTime(record.at)}</th>
              <td className="text" title={record.host}>
                {record.host}
              </td>
              <td className="text">{purposeLabel(record.purpose)}</td>
              <td className="text">{record.method}</td>
              <td>{record.status ?? "—"}</td>
              <td className="text" title={record.error}>
                {outcomeLabel(record.outcome)}
              </td>
              <td>{formatBytes(record.bytesOut)}</td>
              <td>{formatBytes(record.bytesIn)}</td>
              <td>{formatDuration(record.durationMs)}</td>
              <td className="text">{record.sessionId ?? "—"}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function Filters({ filters, onFilters, onRefresh, loading }: Pick<PrivacyViewProps, "filters" | "onFilters" | "onRefresh" | "loading">) {
  const [host, setHost] = useState(filters.host);
  const [session, setSession] = useState(filters.session);
  const apply = () => onFilters({ host, session });
  const onEnter = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key !== "Enter") return;
    event.preventDefault();
    apply();
  };
  return (
    <div className="toolbar" role="group" aria-label={t("Filters")}>
      <label>
        {t("Range")}
        <select value={filters.range} onChange={(event) => { const range = oneOf(event.currentTarget.value, RANGES); if (range) onFilters({ range }); }}>
          {RANGES.map((range) => (
            <option key={range} value={range}>
              {rangeLabel(range)}
            </option>
          ))}
        </select>
      </label>
      <label>
        {t("Purpose")}
        <select value={filters.purpose} onChange={(event) => { const purpose = oneOf(event.currentTarget.value, PURPOSES); if (purpose) onFilters({ purpose }); }}>
          {PURPOSES.map((purpose) => (
            <option key={purpose} value={purpose}>
              {purposeFilterLabel(purpose)}
            </option>
          ))}
        </select>
      </label>
      <label>
        {t("Outcome")}
        <select value={filters.outcome} onChange={(event) => { const outcome = oneOf(event.currentTarget.value, OUTCOMES); if (outcome) onFilters({ outcome }); }}>
          {OUTCOMES.map((outcome) => (
            <option key={outcome} value={outcome}>
              {outcomeLabel(outcome)}
            </option>
          ))}
        </select>
      </label>
      <label>
        {t("Host")}
        <input type="text" id="filter-host" value={host} spellCheck={false} placeholder="api.example.com" onChange={(event) => setHost(event.currentTarget.value)} onKeyDown={onEnter} />
      </label>
      <label>
        {t("Session")}
        <input type="text" id="filter-session" value={session} spellCheck={false} onChange={(event) => setSession(event.currentTarget.value)} onKeyDown={onEnter} />
      </label>
      <Button secondary onClick={apply}>
        {t("Apply")}
      </Button>
      <Button secondary onClick={onRefresh}>
        {t("Refresh")}
      </Button>
      {loading ? <ProgressRing aria-label={t("Loading")} /> : null}
    </div>
  );
}

export function PrivacyView(props: PrivacyViewProps) {
  const { activity } = props;
  return (
    <main aria-busy={props.loading}>
      <h1>{t("Privacy")}</h1>
      <Scope />
      <LocalOnly network={props.network} networkBusy={props.networkBusy} networkStatus={props.networkStatus} networkError={props.networkError} onLocalOnly={props.onLocalOnly} onAllowHosts={props.onAllowHosts} />
      <section aria-labelledby="activity-heading">
        <h2 id="activity-heading">{t("Network activity")}</h2>
        <Filters filters={props.filters} onFilters={props.onFilters} onRefresh={props.onRefresh} loading={props.loading} />
        <div aria-live="polite">
          {props.error ? (
            <div className="error" role="alert">
              {props.error}
            </div>
          ) : null}
        </div>
        {activity ? (
          activity.records.length === 0 && activity.summary.length === 0 && activity.nextCursor === null ? (
            <p className="hint">{t("No requests in this range.")}</p>
          ) : (
            <>
              <h3>{t("By host")}</h3>
              <SummaryTable rows={activity.summary} complete={activity.summaryComplete} />
              <h3>{t("Requests")}</h3>
              <ActivityTable records={activity.records} />
              {activity.nextCursor !== null ? (
                <div className="row-actions start">
                  <Button secondary disabled={props.loading} onClick={props.onLoadOlder}>
                    {t("Load older requests")}
                  </Button>
                </div>
              ) : null}
            </>
          )
        ) : null}
        {activity && activity.malformed > 0 ? <p className="hint">{t("{0} lines in the log couldn't be read and were skipped.", activity.malformed)}</p> : null}
      </section>
    </main>
  );
}
