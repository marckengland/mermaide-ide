// The Usage panel's markup (R15.4 to R15.8). Presentational: all data comes in as props, so it
// renders the same in tests as in the webview.
import type { CacheHealthReport, UsageGroup, UsageReport, UsageRow } from "@mermaide/protocol";
import { useEffect, useRef, type ReactNode } from "react";
import type { CostScope } from "../shared/cost.ts";
import type { CostEntry } from "../shared/cost-store.ts";
import { ReceiptCard } from "../shared/CostViews.tsx";
import { Button, Option, ProgressRing, Select } from "../shared/controls.tsx";
import { oneOf, valueOf } from "../shared/events.ts";
import { formatPercent, formatTokens, formatUsd } from "../shared/format.ts";
import { t } from "../shared/l10n.ts";
import { cacheAdvice, compareModels, GROUPS, groupLabel, RANGES, rangeLabel, totals, type RangeId } from "./model.ts";

export interface UsageViewProps {
  readonly budgetControls?: ReactNode;
  readonly group: UsageGroup;
  readonly range: RangeId;
  readonly scope: "all" | "workspace";
  readonly report: UsageReport | undefined;
  readonly models: UsageReport | undefined;
  readonly days: UsageReport | undefined;
  readonly cache: CacheHealthReport | undefined;
  readonly loading: boolean;
  readonly error: string | undefined;
  readonly exportStatus: string | undefined;
  readonly onGroup: (group: UsageGroup) => void;
  readonly onRange: (range: RangeId) => void;
  readonly onScope: (scope: "all" | "workspace") => void;
  readonly onExport: () => void;
  readonly onRefresh: () => void;
  /** The receipt the user opened from a session, spec, or task row, and its figures. */
  readonly receipt: { readonly scope: CostScope; readonly entry: CostEntry | undefined } | undefined;
  readonly onReceipt: (scope: CostScope | undefined) => void;
}

const SCOPES = ["all", "workspace"] as const;

/** A cost cell: "≥ $x" when some calls in it are incomplete (never shown as final, R15.1). */
function Cost({ value, incomplete }: { readonly value: number; readonly incomplete: boolean }) {
  return <>{formatUsd(value, { lowerBound: incomplete })}</>;
}

/** The groups whose rows have a receipt. */
function receiptScope(group: UsageGroup, key: string): CostScope | undefined {
  switch (group) {
    case "session":
    case "spec":
    case "task":
      return { kind: group, id: key };
    default:
      return undefined;
  }
}

function BreakdownTable({ group, rows, truncated, onReceipt }: { readonly group: UsageGroup; readonly rows: readonly UsageRow[]; readonly truncated: boolean; readonly onReceipt: UsageViewProps["onReceipt"] }) {
  const sum = totals(rows);
  const incomplete = sum.incompleteCalls > 0;
  return (
    // Focusable, so a table wider than the panel can be scrolled from the keyboard.
    <div className="table-wrap" tabIndex={0} role="region" aria-label={t("Cost by {0}", groupLabel(group).toLowerCase())}>
      <table>
        <caption>{t("Cost by {0}. Cache reads and cache writes are billed separately.", groupLabel(group).toLowerCase())}</caption>
        <thead>
          <tr>
            <th scope="col">{groupLabel(group)}</th>
            <th scope="col">{t("Calls")}</th>
            <th scope="col">{t("Input")}</th>
            <th scope="col">{t("Cache read")}</th>
            <th scope="col">{t("Cache write")}</th>
            <th scope="col">{t("Output")}</th>
            <th scope="col">{t("Input cost")}</th>
            <th scope="col">{t("Cache read cost")}</th>
            <th scope="col">{t("Cache write cost")}</th>
            <th scope="col">{t("Output cost")}</th>
            <th scope="col">{t("Total")}</th>
            <th scope="col">{t("Cache hits")}</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => {
            const rowIncomplete = row.incompleteCalls > 0;
            return (
              <tr key={row.key}>
                <th scope="row" title={row.key}>
                  {receiptScope(group, row.key) ? (
                    <button type="button" className="link" onClick={() => onReceipt(receiptScope(group, row.key))} aria-label={t("Show the receipt for {0}", row.key)}>
                      {row.key}
                    </button>
                  ) : (
                    row.key
                  )}
                  {group === "model" && row.key.startsWith("external/") && <small className="hint">{t("reported by the agent")}</small>}
                </th>
                <td>{row.calls}</td>
                <td>{formatTokens(row.tokens.input)}</td>
                <td>{formatTokens(row.tokens.cacheRead)}</td>
                <td>{formatTokens(row.tokens.cacheWrite5m + row.tokens.cacheWrite1h)}</td>
                <td>{formatTokens(row.tokens.output)}</td>
                <td>
                  <Cost value={row.costUsd.input} incomplete={rowIncomplete} />
                </td>
                <td>
                  <Cost value={row.costUsd.cacheRead} incomplete={rowIncomplete} />
                </td>
                <td>
                  <Cost value={row.costUsd.cacheWrite5m + row.costUsd.cacheWrite1h} incomplete={rowIncomplete} />
                </td>
                <td>
                  <Cost value={row.costUsd.output + row.costUsd.reasoning} incomplete={rowIncomplete} />
                </td>
                <td>
                  <Cost value={row.costUsd.total} incomplete={rowIncomplete} />
                </td>
                <td>{formatPercent(row.cacheHitRate)}</td>
              </tr>
            );
          })}
        </tbody>
        <tfoot>
          <tr>
            <th scope="row">{truncated ? t("Total (first {0} rows)", rows.length) : t("Total")}</th>
            <td>{sum.calls}</td>
            <td>{formatTokens(sum.tokens.input)}</td>
            <td>{formatTokens(sum.tokens.cacheRead)}</td>
            <td>{formatTokens(sum.tokens.cacheWrite5m + sum.tokens.cacheWrite1h)}</td>
            <td>{formatTokens(sum.tokens.output)}</td>
            <td>
              <Cost value={sum.costUsd.input} incomplete={incomplete} />
            </td>
            <td>
              <Cost value={sum.costUsd.cacheRead} incomplete={incomplete} />
            </td>
            <td>
              <Cost value={sum.costUsd.cacheWrite5m + sum.costUsd.cacheWrite1h} incomplete={incomplete} />
            </td>
            <td>
              <Cost value={sum.costUsd.output + sum.costUsd.reasoning} incomplete={incomplete} />
            </td>
            <td>
              <Cost value={sum.costUsd.total} incomplete={incomplete} />
            </td>
            <td>{formatPercent(sum.cacheHitRate)}</td>
          </tr>
        </tfoot>
      </table>
      {incomplete ? (
        <p className="hint">
          {t("{0} calls reported incomplete usage or have no price for a token type, so their totals are lower bounds (≥). {1} calls have no price at all.", sum.incompleteCalls, sum.unpricedCalls)}
        </p>
      ) : null}
    </div>
  );
}

function ModelTable({ rows }: { readonly rows: readonly UsageRow[] }) {
  const models = compareModels(rows);
  return (
    <div className="table-wrap" tabIndex={0} role="region" aria-label={t("Models compared")}>
      <table>
        <caption>{t("Models compared on your own calls in this range, cheapest per call first.")}</caption>
        <thead>
          <tr>
            <th scope="col">{t("Model")}</th>
            <th scope="col">{t("Calls")}</th>
            <th scope="col">{t("Cost")}</th>
            <th scope="col">{t("Per call")}</th>
            <th scope="col">{t("Per 1M tokens")}</th>
            <th scope="col">{t("Cache hits")}</th>
          </tr>
        </thead>
        <tbody>
          {models.map((model) => (
            <tr key={model.model}>
              <th scope="row">{model.model}</th>
              <td>{model.calls}</td>
              <td>{formatUsd(model.costUsd, { lowerBound: model.incomplete })}</td>
              <td>{formatUsd(model.costPerCall, { lowerBound: model.incomplete })}</td>
              <td>{model.costPerMillionTokens === null ? "—" : formatUsd(model.costPerMillionTokens, { lowerBound: model.incomplete })}</td>
              <td>{formatPercent(model.cacheHitRate)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <p className="hint">{t("Cost per accepted completion appears here once spec tasks record their verification results.")}</p>
    </div>
  );
}

const CHART_WIDTH = 720;
const CHART_HEIGHT = 140;

/** Cache hit rate per day as bars, with the 50% warning line (R15.6). A table carries the same data for screen readers. */
export function CacheChart({ rows }: { readonly rows: readonly UsageRow[] }) {
  const days = rows.filter((row) => row.cacheHitRate !== null);
  if (days.length === 0) return <p className="hint">{t("No cache data in this range yet.")}</p>;
  const slot = CHART_WIDTH / days.length;
  const barWidth = Math.max(4, Math.min(40, slot - 6));
  const top = 10;
  const plot = CHART_HEIGHT - top - 22;
  const y = (rate: number) => top + plot * (1 - rate);
  return (
    <figure className="chart">
      <svg viewBox={`0 0 ${CHART_WIDTH} ${CHART_HEIGHT}`} role="img" aria-labelledby="cache-chart-title">
        <title id="cache-chart-title">{t("Cache hit rate per day")}</title>
        <line className="threshold" x1={0} x2={CHART_WIDTH} y1={y(0.5)} y2={y(0.5)} />
        <text x={2} y={y(0.5) - 3}>
          50%
        </text>
        {days.map((row, index) => {
          const rate = row.cacheHitRate ?? 0;
          const x = index * slot + (slot - barWidth) / 2;
          return (
            <g key={row.key}>
              <rect className={rate < 0.5 ? "bar low" : "bar"} x={x} y={y(rate)} width={barWidth} height={Math.max(1, plot * rate)}>
                <title>{`${row.key}: ${formatPercent(rate)}`}</title>
              </rect>
              {days.length <= 14 || index % Math.ceil(days.length / 14) === 0 ? (
                <text x={x + barWidth / 2} y={CHART_HEIGHT - 6} textAnchor="middle">
                  {row.key.slice(5)}
                </text>
              ) : null}
            </g>
          );
        })}
      </svg>
      <table className="visually-hidden">
        <caption>{t("Cache hit rate per day")}</caption>
        <tbody>
          {days.map((row) => (
            <tr key={row.key}>
              <th scope="row">{row.key}</th>
              <td>{formatPercent(row.cacheHitRate)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </figure>
  );
}

function CacheWarning({ cache }: { readonly cache: CacheHealthReport }) {
  const advice = cacheAdvice(cache);
  if (!advice) return null;
  return (
    <div className={cache.warning ? "notice" : "hint"} role={cache.warning ? "alert" : undefined}>
      {cache.warning ? <strong>{t("The latest session's cache hit rate is {0} over its last {1} calls.", formatPercent(cache.rate), cache.calls)} </strong> : null}
      {advice}
    </div>
  );
}

function OpenReceipt({ scope, entry, onClose }: { readonly scope: CostScope; readonly entry: CostEntry | undefined; readonly onClose: () => void }) {
  const close = (
    <Button secondary onClick={onClose}>
      {t("Close receipt")}
    </Button>
  );
  if (!entry || entry.kind === "loading") return <ProgressRing aria-label={t("Loading the receipt")} />;
  if (entry.kind === "failed" && !entry.previous) {
    return (
      <div className="error" role="alert">
        {t("The receipt couldn't be loaded: {0}", entry.message)} {close}
      </div>
    );
  }
  const receipt = entry.kind === "ready" ? entry.receipt : entry.previous;
  if (!receipt) return <p className="hint">{t("{0} has no model calls.", scope.id)}</p>;
  return (
    <FocusOnMount>
      <ReceiptCard receipt={receipt} title={scope.id} actions={close} level={2} />
    </FocusOnMount>
  );
}

/** Moves keyboard focus to a receipt when it opens, so screen readers read it next. */
function FocusOnMount({ children }: { readonly children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => ref.current?.focus(), []);
  return (
    <div ref={ref} tabIndex={-1}>
      {children}
    </div>
  );
}

export function UsageView(props: UsageViewProps) {
  const { report, models, days, cache } = props;
  return (
    <main aria-busy={props.loading}>
      <h1>{t("Usage")}</h1>
      <p className="hint">{t("External-agent figures are reported by the agent. Unreported costs remain unknown.")}</p>
      {props.budgetControls}
      <div className="toolbar" role="group" aria-label={t("Filters")}>
        <label>
          {t("Group by")}
          <Select label={t("Group by")} value={props.group} onChange={(event) => { const group = oneOf(valueOf(event), GROUPS); if (group) props.onGroup(group); }}>
            {GROUPS.map((group) => (
              <Option key={group} value={group}>
                {groupLabel(group)}
              </Option>
            ))}
          </Select>
        </label>
        <label>
          {t("Range")}
          <Select label={t("Range")} value={props.range} onChange={(event) => { const range = oneOf(valueOf(event), RANGES); if (range) props.onRange(range); }}>
            {RANGES.map((range) => (
              <Option key={range} value={range}>
                {rangeLabel(range)}
              </Option>
            ))}
          </Select>
        </label>
        <label>
          {t("Workspaces")}
          <Select label={t("Workspaces")} value={props.scope} onChange={(event) => { const scope = oneOf(valueOf(event), SCOPES); if (scope) props.onScope(scope); }}>
            <Option value="all">{t("All workspaces")}</Option>
            <Option value="workspace">{t("This workspace")}</Option>
          </Select>
        </label>
        <Button secondary onClick={props.onRefresh}>
          {t("Refresh")}
        </Button>
        <Button onClick={props.onExport}>{t("Export CSV")}</Button>
        {props.loading ? <ProgressRing aria-label={t("Loading")} /> : null}
      </div>
      <div aria-live="polite">
        {props.exportStatus ? <p className="hint">{props.exportStatus}</p> : null}
        {props.error ? (
          <div className="error" role="alert">
            {props.error}
          </div>
        ) : null}
      </div>
      {cache ? <CacheWarning cache={cache} /> : null}
      {props.receipt ? <OpenReceipt scope={props.receipt.scope} entry={props.receipt.entry} onClose={() => props.onReceipt(undefined)} /> : null}
      {report ? (
        report.rows.length === 0 ? (
          <p className="hint">{t("No model calls in this range yet.")}</p>
        ) : (
          <BreakdownTable group={report.group} rows={report.rows} truncated={report.truncated} onReceipt={props.onReceipt} />
        )
      ) : null}
      <h2>{t("Cache hit rate")}</h2>
      {days ? <CacheChart rows={days.rows} /> : null}
      <h2>{t("Models on your work")}</h2>
      {models && models.rows.length > 0 ? <ModelTable rows={models.rows} /> : <p className="hint">{t("No model calls in this range yet.")}</p>}
    </main>
  );
}
