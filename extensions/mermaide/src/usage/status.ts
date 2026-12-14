import { CacheHealthReport, UsageReport, type RouteId, type WebviewCallError } from "@mermaide/protocol";

/** What the usage status-bar item shows (R15.4): the current session's cost, today's cost, and the cache hit rate. */
export interface UsageSnapshot {
  readonly todayUsd: number;
  readonly todayIncomplete: boolean;
  readonly session: { readonly usd: number; readonly incomplete: boolean; readonly calls: number } | null;
  readonly cacheRate: number | null;
  readonly cacheWarning: boolean;
}

type Call = (route: RouteId, request: unknown) => Promise<{ readonly ok: true; readonly value: unknown } | { readonly ok: false; readonly error: WebviewCallError }>;

const usd = (value: number, lowerBound: boolean) => `${lowerBound ? "≥" : ""}$${value < 0.01 && value > 0 ? value.toFixed(4) : value.toFixed(2)}`;

/** The status-bar text and tooltip for a snapshot (codicons in `$(…)`). */
export function describeUsage(snapshot: UsageSnapshot | undefined, t: (message: string, ...args: (string | number)[]) => string): { readonly text: string; readonly tooltip: string } {
  if (!snapshot) return { text: "$(graph) —", tooltip: t("Usage isn't available until the Agent Core is running. Click to open Usage.") };
  const parts: string[] = [];
  if (snapshot.session) parts.push(usd(snapshot.session.usd, snapshot.session.incomplete));
  parts.push(t("today {0}", usd(snapshot.todayUsd, snapshot.todayIncomplete)));
  if (snapshot.cacheRate !== null) parts.push(t("{0}% cached", Math.round(snapshot.cacheRate * 100)));
  const lines = [
    snapshot.session ? t("This session: {0} over {1} model calls", usd(snapshot.session.usd, snapshot.session.incomplete), snapshot.session.calls) : t("No model calls in this window yet"),
    t("Today, all workspaces: {0}", usd(snapshot.todayUsd, snapshot.todayIncomplete)),
    snapshot.cacheRate === null ? t("Cache hit rate: not reported") : t("Cache hit rate (last 20 calls): {0}%", Math.round(snapshot.cacheRate * 100)),
  ];
  if (snapshot.cacheWarning) lines.push(t("The cache hit rate is under 50%. Open Usage to see why."));
  if (snapshot.todayIncomplete || snapshot.session?.incomplete) lines.push(t("≥ means some calls reported incomplete usage, so the total is a lower bound."));
  lines.push(t("Click to open Usage."));
  return { text: `${snapshot.cacheWarning ? "$(warning)" : "$(graph)"} ${parts.join(" · ")}`, tooltip: lines.join("\n") };
}

/** Local midnight today, as an ISO string. */
export function startOfToday(now: Date): string {
  const day = new Date(now);
  day.setHours(0, 0, 0, 0);
  return day.toISOString();
}

/**
 * Keeps the usage snapshot current: refreshed when a model call finishes (`model.usage`), when
 * the Core becomes healthy, and when asked. Refreshes are coalesced, and a slow older one never
 * overwrites a newer one.
 */
export class UsageStatus {
  readonly #call: Call;
  readonly #now: () => Date;
  readonly #onChange: (snapshot: UsageSnapshot | undefined) => void;
  #session: string | undefined;
  #timer: ReturnType<typeof setTimeout> | undefined;
  #generation = 0;

  constructor(options: { readonly call: Call; readonly onChange: (snapshot: UsageSnapshot | undefined) => void; readonly now?: () => Date }) {
    this.#call = options.call;
    this.#onChange = options.onChange;
    this.#now = options.now ?? (() => new Date());
  }

  /** A model call finished in `sessionId` (from a `model.usage` event). */
  noteUsage(sessionId: string | undefined): void {
    if (sessionId) this.#session = sessionId;
    this.schedule();
  }

  schedule(delayMs = 300): void {
    clearTimeout(this.#timer);
    this.#timer = setTimeout(() => void this.refresh(), delayMs);
  }

  async refresh(): Promise<void> {
    const mine = ++this.#generation;
    const session = this.#session;
    const [today, sessionReport, health] = await Promise.all([
      this.#call("getUsage", { query: { group: "day", from: startOfToday(this.#now()) } }),
      session ? this.#call("getUsage", { query: { group: "session", session } }) : Promise.resolve(undefined),
      session ? this.#call("getCacheHealth", { query: { session } }) : Promise.resolve(undefined),
    ]);
    if (mine !== this.#generation) return;
    const todayParsed = today.ok ? UsageReport.safeParse(today.value) : undefined;
    if (!todayParsed?.success) {
      this.#onChange(undefined);
      return;
    }
    const sessionParsed = sessionReport?.ok ? UsageReport.safeParse(sessionReport.value) : undefined;
    const healthParsed = health?.ok ? CacheHealthReport.safeParse(health.value) : undefined;
    const sessionRow = sessionParsed?.success ? sessionParsed.data.rows[0] : undefined;
    this.#onChange({
      todayUsd: todayParsed.data.rows.reduce((sum, row) => sum + row.costUsd.total, 0),
      todayIncomplete: todayParsed.data.rows.some((row) => row.incompleteCalls > 0),
      session: sessionRow ? { usd: sessionRow.costUsd.total, incomplete: sessionRow.incompleteCalls > 0, calls: sessionRow.calls } : null,
      cacheRate: healthParsed?.success ? healthParsed.data.rate : null,
      cacheWarning: healthParsed?.success ? healthParsed.data.warning : false,
    });
  }

  dispose(): void {
    clearTimeout(this.#timer);
    this.#generation++;
  }
}

/** The session a `model.usage` event's data is about. */
export function usageSession(data: unknown): string | undefined {
  if (typeof data !== "object" || data === null || !("record" in data)) return undefined;
  const record = data.record;
  return typeof record === "object" && record !== null && "sessionId" in record && typeof record.sessionId === "string" ? record.sessionId : undefined;
}
