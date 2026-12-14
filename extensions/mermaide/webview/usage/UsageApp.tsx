// The Usage panel's state: loads rollups through the host, refreshes when a model call finishes
// (the `model.usage` event) or the Core restarts, and exports CSV.
import { CacheHealthReport, UsageExport, UsageReport, type UsageGroup } from "@mermaide/protocol";
import { useCallback, useEffect, useRef, useState } from "react";
import type { CostScope } from "../shared/cost.ts";
import { useCostStore, useTrackedCost } from "../shared/cost-store.ts";
import type { HostChannel } from "../shared/host.ts";
import { t } from "../shared/l10n.ts";
import { rangeStart, type RangeId } from "./model.ts";
import { UsageView } from "./UsageView.tsx";
import { BillingControls } from "./BillingControls.tsx";
import { BudgetControls } from "./BudgetControls.tsx";

/** Coalesce bursts of `model.usage` events (parallel sessions) into one refresh. */
const REFRESH_DEBOUNCE_MS = 400;

/** The session a `model.usage` event is about. */
function sessionOf(data: unknown): string | undefined {
  if (typeof data !== "object" || data === null || !("record" in data)) return undefined;
  const record = data.record;
  return typeof record === "object" && record !== null && "sessionId" in record && typeof record.sessionId === "string" ? record.sessionId : undefined;
}

/** Module-level, so the default clock is the same function on every render (it's a hook dependency). */
const systemNow = (): Date => new Date();

export function UsageApp({ host, now = systemNow }: { readonly host: HostChannel; readonly now?: () => Date }) {
  const [group, setGroup] = useState<UsageGroup>("day");
  const [range, setRange] = useState<RangeId>("7d");
  const [scope, setScope] = useState<"all" | "workspace">("all");
  const [report, setReport] = useState<UsageReport>();
  const [models, setModels] = useState<UsageReport>();
  const [days, setDays] = useState<UsageReport>();
  const [cache, setCache] = useState<CacheHealthReport>();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string>();
  const [exportStatus, setExportStatus] = useState<string>();
  const [receiptScope, setReceiptScope] = useState<CostScope>();
  const costs = useCostStore(host);
  const receiptEntry = useTrackedCost(costs, receiptScope);
  const latestSession = useRef<string | undefined>(undefined);
  const generation = useRef(0);

  const load = useCallback(async () => {
    const mine = ++generation.current;
    setLoading(true);
    const from = rangeStart(range, now());
    const base = { ...(from ? { from } : {}), scope };
    const [main, byModel, byDay, bySession] = await Promise.all([
      host.call("getUsage", { query: { ...base, group } }, UsageReport),
      host.call("getUsage", { query: { ...base, group: "model" } }, UsageReport),
      host.call("getUsage", { query: { ...base, group: "day" } }, UsageReport),
      latestSession.current ? Promise.resolve(undefined) : host.call("getUsage", { query: { ...base, group: "session" } }, UsageReport),
    ]);
    // A slower, older load must not overwrite a newer one.
    if (mine !== generation.current) return;
    if (bySession?.ok) latestSession.current = [...bySession.value.rows].sort((a, b) => b.lastAt.localeCompare(a.lastAt))[0]?.key;
    const session = latestSession.current;
    const health = session ? await host.call("getCacheHealth", { query: { session } }, CacheHealthReport) : undefined;
    if (mine !== generation.current) return;
    const failed = [main, byModel, byDay, health].find((result) => result && !result.ok);
    setError(failed && !failed.ok ? t("Usage couldn't be loaded: {0}", failed.error.message) : undefined);
    if (main.ok) setReport(main.value);
    if (byModel.ok) setModels(byModel.value);
    if (byDay.ok) setDays(byDay.value);
    setCache(health?.ok ? health.value : undefined);
    setLoading(false);
  }, [host, group, range, scope, now]);

  useEffect(() => {
    void load();
  }, [load]);

  const loadRef = useRef(load);
  loadRef.current = load;
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const refresh = () => {
      clearTimeout(timer);
      timer = setTimeout(() => void loadRef.current(), REFRESH_DEBOUNCE_MS);
    };
    const stops = [
      host.subscribe(["model.usage"], (event) => {
        const session = sessionOf(event.data);
        if (session) latestSession.current = session;
        refresh();
      }),
      host.onReset(refresh),
      host.onStatus((state) => {
        if (state.kind === "healthy") refresh();
      }),
    ];
    return () => {
      clearTimeout(timer);
      for (const stop of stops) stop();
    };
  }, [host]);

  const onExport = useCallback(async () => {
    setExportStatus(t("Exporting…"));
    const from = rangeStart(range, now());
    const exported = await host.call("exportUsage", { query: { ...(from ? { from } : {}), scope } }, UsageExport);
    if (!exported.ok) {
      setExportStatus(t("The export failed: {0}", exported.error.message));
      return;
    }
    const saved = await host.save(exported.value.filename, exported.value.csv);
    if (!saved.ok) setExportStatus(t("The export failed: {0}", saved.error.message));
    else if (saved.value === null) setExportStatus(undefined);
    else setExportStatus(exported.value.truncated ? t("Saved the newest {0} calls (the export limit).", exported.value.rows) : t("Saved {0} calls.", exported.value.rows));
  }, [host, range, scope, now]);

  return (
    <UsageView
      budgetControls={<><BudgetControls host={host} /><BillingControls host={host} /></>}
      group={group}
      range={range}
      scope={scope}
      report={report}
      models={models}
      days={days}
      cache={cache}
      loading={loading}
      error={error}
      exportStatus={exportStatus}
      onGroup={setGroup}
      onRange={setRange}
      onScope={setScope}
      onExport={() => void onExport()}
      onRefresh={() => {
        void load();
        void costs?.refresh();
      }}
      receipt={receiptScope ? { scope: receiptScope, entry: receiptEntry } : undefined}
      onReceipt={setReceiptScope}
    />
  );
}
