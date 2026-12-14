/**
 * The dogfood gate's math (task 3.10, design: "Milestone gates and dogfooding"). Pure functions
 * over what the Core and the IDE recorded locally: nothing here reads files or the clock.
 *
 * A dogfood session is one IDE window's life (every Core the window started, restarts included),
 * or one Core run when the Core was started without the IDE. A session is crash-free only when
 * nothing went wrong inside Mermaide during it: no Core crash, unclean exit, or unexpected
 * restart, no turn that failed from an internal error, and no extension-host error. That's
 * stricter than the usual "crash-free" (which ignores handled errors), on purpose: the gate is
 * about whether the maintainer could rely on the build all day.
 *
 * The gate "held" on a day when the day was used (at least one session) and, over the rolling
 * window of `budgets.days` days ending that day, the crash-free rate and the perf budgets held.
 * It passes once it has held for `budgets.days` consecutive days, and the security corpora and
 * the issue log check pass too. Days are local calendar days; a session belongs to the day it
 * started.
 */

export type SessionOutcome = "ok" | "errored" | "crashed";

/** Core-side reliability events. Only the internal kinds count against a session. */
export type ReliabilityKind = "turn_internal_error" | "runtime_error" | "store_failure" | "turn_external_error";
export const COUNTED_RELIABILITY_KINDS: ReadonlySet<ReliabilityKind> = new Set(["turn_internal_error", "runtime_error", "store_failure"]);

/** What the IDE's extension host records (`<data>/dogfood/ide.jsonl`). */
export type IdeEventKind = "window_start" | "window_end" | "core_exit" | "core_failed" | "extension_error";

export type RunOutcome = "running" | "clean" | "crashed";

export interface RunRecord {
  readonly id: string;
  readonly sessionId: string;
  readonly startedMs: number;
  readonly outcome: RunOutcome;
  readonly detail: string | null;
}

export interface ReliabilityRecord {
  readonly tsMs: number;
  readonly sessionId: string;
  readonly kind: ReliabilityKind;
  readonly detail: string;
}

export interface IdeRecord {
  readonly atMs: number;
  readonly sessionId: string;
  readonly kind: IdeEventKind;
  readonly detail: string;
}

export type PerfMetric = "startup_ms" | "model_overhead_ms" | "idle_cpu_pct" | "rss_mb";

export interface PerfSample {
  readonly tsMs: number;
  readonly metric: PerfMetric;
  readonly value: number;
}

export interface DogfoodSession {
  readonly id: string;
  readonly startedMs: number;
  readonly outcome: SessionOutcome;
  /** Why it isn't `ok`, one line per problem, oldest first. */
  readonly reasons: readonly string[];
  readonly coreRuns: number;
}

/** The gate's targets: design.md's milestone table and R41. perf/budgets.json holds the perf numbers. */
export interface GateBudgets {
  /** Crash-free sessions, as a fraction (design: ≥ 99.5% in dogfooding). */
  readonly crashFreeRate: number;
  /** Consecutive days of daily use the gates must hold for (task 3.10: two weeks). */
  readonly days: number;
  /** R41.3: the Core ready (handshake) within 2 s; judged at p95. */
  readonly startupMsP95: number;
  /** R41.4: at most 50 ms per model call on top of the provider; judged at p95 (design). */
  readonly modelOverheadMsP95: number;
  /** R41.6 "close to no CPU" while idle, as the mean share of one core, in percent. */
  readonly idleCpuPctMean: number;
  /** R41.6 memory target. Null until one is published (task 8.4): RSS is then reported, not judged. */
  readonly idleRssMbP95: number | null;
}

export const DEFAULT_GATE_BUDGETS: GateBudgets = {
  crashFreeRate: 0.995,
  days: 14,
  startupMsP95: 2000,
  modelOverheadMsP95: 50,
  idleCpuPctMean: 1,
  idleRssMbP95: null,
};

/** Group the raw records into sessions and give each its outcome. */
export function summarizeSessions(input: { readonly runs: readonly RunRecord[]; readonly events: readonly ReliabilityRecord[]; readonly ide: readonly IdeRecord[] }): DogfoodSession[] {
  interface Draft {
    startedMs: number;
    crashed: boolean;
    errored: boolean;
    runs: number;
    reasons: { readonly at: number; readonly text: string }[];
  }
  const drafts = new Map<string, Draft>();
  const draft = (id: string, at: number): Draft => {
    let found = drafts.get(id);
    if (!found) {
      found = { startedMs: at, crashed: false, errored: false, runs: 0, reasons: [] };
      drafts.set(id, found);
    }
    found.startedMs = Math.min(found.startedMs, at);
    return found;
  };
  for (const run of input.runs) {
    const session = draft(run.sessionId, run.startedMs);
    session.runs += 1;
    if (run.outcome === "crashed") {
      session.crashed = true;
      session.reasons.push({ at: run.startedMs, text: `Core run ${run.id} crashed: ${run.detail ?? "no detail"}` });
    }
  }
  for (const event of input.events) {
    const session = draft(event.sessionId, event.tsMs);
    if (!COUNTED_RELIABILITY_KINDS.has(event.kind)) continue;
    session.errored = true;
    session.reasons.push({ at: event.tsMs, text: `${event.kind.replaceAll("_", " ")}: ${event.detail}` });
  }
  for (const event of input.ide) {
    const session = draft(event.sessionId, event.atMs);
    switch (event.kind) {
      case "window_start":
      case "window_end":
        break;
      case "core_exit":
        session.crashed = true;
        session.reasons.push({ at: event.atMs, text: `the IDE saw the Core exit: ${event.detail}` });
        break;
      case "core_failed":
        session.crashed = true;
        session.reasons.push({ at: event.atMs, text: `the IDE gave up on the Core: ${event.detail}` });
        break;
      case "extension_error":
        session.errored = true;
        session.reasons.push({ at: event.atMs, text: `extension error: ${event.detail}` });
        break;
      default: {
        const _exhaustive: never = event.kind;
        return _exhaustive;
      }
    }
  }
  return [...drafts.entries()]
    .map(([id, session]) => ({
      id,
      startedMs: session.startedMs,
      outcome: session.crashed ? ("crashed" as const) : session.errored ? ("errored" as const) : ("ok" as const),
      reasons: session.reasons.sort((a, b) => a.at - b.at).map((reason) => reason.text),
      coreRuns: session.runs,
    }))
    .sort((a, b) => a.startedMs - b.startedMs || a.id.localeCompare(b.id));
}

/** The local calendar day of a timestamp, as `YYYY-MM-DD`. */
export function dayOf(ms: number): string {
  const date = new Date(ms);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

/** The calendar day `n` days after `day` (negative for before). Calendar math, so DST changes don't matter. */
export function addDays(day: string, n: number): string {
  const [year = 0, month = 1, date = 1] = day.split("-").map(Number);
  return dayOf(new Date(year, month - 1, date + n, 12).getTime());
}

/** Nearest-rank percentile (`p` in 0..1) of a non-empty list, or null for an empty one. */
export function percentile(values: readonly number[], p: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.min(sorted.length, Math.max(1, Math.ceil(p * sorted.length)));
  return sorted[rank - 1] ?? null;
}

const mean = (values: readonly number[]): number | null => (values.length === 0 ? null : values.reduce((sum, value) => sum + value, 0) / values.length);

/** Crash-free rate of a set of sessions, or null without any. */
export function crashFreeRate(sessions: readonly DogfoodSession[]): number | null {
  return sessions.length === 0 ? null : sessions.filter((session) => session.outcome === "ok").length / sessions.length;
}

export interface PerfSummary {
  readonly startupMsP95: number | null;
  readonly startupSamples: number;
  readonly modelOverheadMsP95: number | null;
  readonly modelOverheadSamples: number;
  readonly idleCpuPctMean: number | null;
  readonly idleSamples: number;
  readonly idleRssMbP95: number | null;
}

export function summarizePerf(samples: readonly PerfSample[]): PerfSummary {
  const of = (metric: PerfMetric) => samples.filter((sample) => sample.metric === metric).map((sample) => sample.value);
  const startup = of("startup_ms");
  const overhead = of("model_overhead_ms");
  const cpu = of("idle_cpu_pct");
  return {
    startupMsP95: percentile(startup, 0.95),
    startupSamples: startup.length,
    modelOverheadMsP95: percentile(overhead, 0.95),
    modelOverheadSamples: overhead.length,
    idleCpuPctMean: mean(cpu),
    idleSamples: cpu.length,
    idleRssMbP95: percentile(of("rss_mb"), 0.95),
  };
}

export interface DaySummary {
  readonly day: string;
  readonly sessions: number;
  readonly ok: number;
  readonly errored: number;
  readonly crashed: number;
  /** That day's own crash-free rate and perf, for the day table. */
  readonly crashFreeRate: number | null;
  readonly perf: PerfSummary;
  /** Crash-free rate over the `budgets.days` days ending on this day (the rolling window). */
  readonly rollingCrashFreeRate: number | null;
  /**
   * The gate held on this day: the day was used, and over the rolling window ending on it the
   * crash-free rate and every perf budget with samples held. A single day's rate isn't judged on
   * its own: with a handful of sessions a day, 99.5% would mean "no crash ever".
   */
  readonly held: boolean;
  /** Why it didn't hold, when it didn't. */
  readonly problems: readonly string[];
}

function summarizeDay(input: { readonly day: string; readonly sessions: readonly DogfoodSession[]; readonly samples: readonly PerfSample[]; readonly rollingSessions: readonly DogfoodSession[]; readonly rollingSamples: readonly PerfSample[]; readonly budgets: GateBudgets }): DaySummary {
  const { sessions, budgets } = input;
  const rolling = crashFreeRate(input.rollingSessions);
  const problems: string[] = [];
  if (sessions.length === 0) problems.push("no sessions (not used)");
  if (rolling !== null && rolling < budgets.crashFreeRate) problems.push(`rolling crash-free ${percent(rolling)} < ${percent(budgets.crashFreeRate)}`);
  problems.push(...perfProblems(summarizePerf(input.rollingSamples), budgets));
  return {
    day: input.day,
    sessions: sessions.length,
    ok: sessions.filter((session) => session.outcome === "ok").length,
    errored: sessions.filter((session) => session.outcome === "errored").length,
    crashed: sessions.filter((session) => session.outcome === "crashed").length,
    crashFreeRate: crashFreeRate(sessions),
    perf: summarizePerf(input.samples),
    rollingCrashFreeRate: rolling,
    held: problems.length === 0,
    problems,
  };
}

/** Budgets a perf summary breaks. A metric without samples breaks nothing. */
function perfProblems(perf: PerfSummary, budgets: GateBudgets): string[] {
  const problems: string[] = [];
  if (perf.startupMsP95 !== null && perf.startupMsP95 >= budgets.startupMsP95) problems.push(`startup p95 ${ms(perf.startupMsP95)} ≥ ${ms(budgets.startupMsP95)}`);
  if (perf.modelOverheadMsP95 !== null && perf.modelOverheadMsP95 >= budgets.modelOverheadMsP95) problems.push(`overhead p95 ${ms(perf.modelOverheadMsP95)} ≥ ${ms(budgets.modelOverheadMsP95)}`);
  if (perf.idleCpuPctMean !== null && perf.idleCpuPctMean > budgets.idleCpuPctMean) problems.push(`idle CPU ${perf.idleCpuPctMean.toFixed(2)}% > ${budgets.idleCpuPctMean}%`);
  if (budgets.idleRssMbP95 !== null && perf.idleRssMbP95 !== null && perf.idleRssMbP95 > budgets.idleRssMbP95) problems.push(`RSS p95 ${perf.idleRssMbP95.toFixed(0)} MB > ${budgets.idleRssMbP95} MB`);
  return problems;
}

export interface Streak {
  /** Consecutive days that held, ending on `endsOn`. */
  readonly days: number;
  readonly endsOn: string;
}

/**
 * Consecutive days that held, counting back from today. Today is still going, so a today
 * without sessions yet doesn't break the streak (it's counted from yesterday), but a today that
 * already failed does.
 */
export function streakOf(daily: ReadonlyMap<string, DaySummary>, today: string): Streak {
  const endsOn = (daily.get(today)?.sessions ?? 0) > 0 ? today : addDays(today, -1);
  let days = 0;
  for (let day = endsOn; daily.get(day)?.held === true; day = addDays(day, -1)) days += 1;
  return { days, endsOn };
}

export type GateStatus = "pass" | "fail" | "pending" | "not_run" | "info";

export interface GateResult {
  readonly id: "crash_free" | "startup" | "model_overhead" | "idle_cpu" | "idle_rss" | "security" | "issues" | "streak";
  readonly label: string;
  readonly status: GateStatus;
  /** What was measured, for people. */
  readonly value: string;
  readonly target: string;
  readonly detail: string | null;
}

/** One security corpus run by the gate check (the sandbox escape corpus, the policy property tests, the redaction corpus). */
export interface SecuritySuiteResult {
  readonly name: string;
  readonly files: readonly string[];
  readonly passed: number;
  readonly failed: number;
  readonly skipped: number;
  /** Set when the suite couldn't run at all. */
  readonly error: string | null;
}

/** The issue log check (docs/dogfood/issues.yaml). */
export interface IssueLogResult {
  readonly problems: readonly string[];
  readonly total: number;
  readonly open: number;
  readonly openBlockers: readonly string[];
}

export interface GateReport {
  readonly generatedAt: string;
  readonly today: string;
  readonly window: { readonly from: string; readonly to: string };
  readonly budgets: GateBudgets;
  readonly gates: readonly GateResult[];
  readonly streak: Streak;
  /** Every day of the window, oldest first. */
  readonly days: readonly DaySummary[];
  /** Sessions in the window that weren't crash-free, with why. */
  readonly problemSessions: readonly DogfoodSession[];
  readonly passed: boolean;
  /** `passed`, `failed` (a gate failed or didn't run), or `pending` (nothing failed, but not enough data yet). */
  readonly verdict: "passed" | "failed" | "pending";
}

/**
 * Judge the gate for the window of `budgets.days` days that ends on the streak's last day.
 * Security and the issue log are judged only when given; left out, they show as not run.
 */
export function evaluateGate(input: {
  readonly sessions: readonly DogfoodSession[];
  readonly samples: readonly PerfSample[];
  readonly nowMs: number;
  readonly budgets?: GateBudgets;
  readonly security?: readonly SecuritySuiteResult[] | undefined;
  readonly issues?: IssueLogResult | undefined;
}): GateReport {
  const budgets = input.budgets ?? DEFAULT_GATE_BUDGETS;
  const today = dayOf(input.nowMs);
  const sessionsByDay = groupBy(input.sessions, (session) => dayOf(session.startedMs));
  const samplesByDay = groupBy(input.samples, (sample) => dayOf(sample.tsMs));
  // Every day with data, plus enough days before today to judge the streak and the window.
  const firstDay = [...sessionsByDay.keys(), ...samplesByDay.keys()].sort()[0] ?? today;
  const earliest = [firstDay, addDays(today, -budgets.days)].sort()[0] ?? today;
  const daily = new Map<string, DaySummary>();
  for (let day = earliest; day <= today; day = addDays(day, 1)) {
    const rollingDays = Array.from({ length: budgets.days }, (_, back) => addDays(day, -back));
    daily.set(
      day,
      summarizeDay({
        day,
        sessions: sessionsByDay.get(day) ?? [],
        samples: samplesByDay.get(day) ?? [],
        rollingSessions: rollingDays.flatMap((d) => sessionsByDay.get(d) ?? []),
        rollingSamples: rollingDays.flatMap((d) => samplesByDay.get(d) ?? []),
        budgets,
      }),
    );
  }
  const streak = streakOf(daily, today);
  const to = streak.endsOn;
  const from = addDays(to, -(budgets.days - 1));
  const inWindow = (day: string) => day >= from && day <= to;
  const windowSessions = input.sessions.filter((session) => inWindow(dayOf(session.startedMs)));
  const perf = summarizePerf(input.samples.filter((sample) => inWindow(dayOf(sample.tsMs))));
  const rate = crashFreeRate(windowSessions);
  const gates: GateResult[] = [
    {
      id: "crash_free",
      label: "Crash-free sessions",
      status: rate === null ? "pending" : rate >= budgets.crashFreeRate ? "pass" : "fail",
      value: rate === null ? "no sessions yet" : `${percent(rate)} of ${windowSessions.length} session${windowSessions.length === 1 ? "" : "s"}`,
      target: `≥ ${percent(budgets.crashFreeRate)} over ${budgets.days} days`,
      detail: rate === null ? null : `${windowSessions.filter((s) => s.outcome === "crashed").length} crashed, ${windowSessions.filter((s) => s.outcome === "errored").length} with internal errors`,
    },
    perfGate({ id: "startup", label: "Core startup (handshake)", value: perf.startupMsP95, samples: perf.startupSamples, budget: budgets.startupMsP95, unit: "ms", stat: "p95", strictlyBelow: true }),
    perfGate({ id: "model_overhead", label: "Overhead per model call", value: perf.modelOverheadMsP95, samples: perf.modelOverheadSamples, budget: budgets.modelOverheadMsP95, unit: "ms", stat: "p95", strictlyBelow: true }),
    perfGate({ id: "idle_cpu", label: "Idle CPU", value: perf.idleCpuPctMean, samples: perf.idleSamples, budget: budgets.idleCpuPctMean, unit: "%", stat: "mean", strictlyBelow: false }),
    budgets.idleRssMbP95 === null
      ? { id: "idle_rss", label: "Idle memory (RSS)", status: "info", value: perf.idleRssMbP95 === null ? "no samples yet" : `p95 ${perf.idleRssMbP95.toFixed(0)} MB`, target: "none published yet; task 8.4 sets one", detail: null }
      : perfGate({ id: "idle_rss", label: "Idle memory (RSS)", value: perf.idleRssMbP95, samples: perf.idleSamples, budget: budgets.idleRssMbP95, unit: "MB", stat: "p95", strictlyBelow: false }),
    securityGate(input.security),
    issuesGate(input.issues),
    {
      id: "streak",
      label: "Consecutive days held",
      status: streak.days >= budgets.days ? "pass" : "pending",
      value: `${streak.days} of ${budgets.days} days`,
      target: `${budgets.days} consecutive days of daily use`,
      detail: streakDetail(daily, streak, today, budgets),
    },
  ];
  const judged = gates.filter((gate) => gate.status !== "info");
  const passed = judged.every((gate) => gate.status === "pass");
  const failed = judged.some((gate) => gate.status === "fail" || gate.status === "not_run");
  return {
    generatedAt: new Date(input.nowMs).toISOString(),
    today,
    window: { from, to },
    budgets,
    gates,
    streak,
    days: [...daily.values()].filter((day) => inWindow(day.day)),
    problemSessions: windowSessions.filter((session) => session.outcome !== "ok"),
    passed,
    verdict: passed ? "passed" : failed ? "failed" : "pending",
  };
}

function perfGate(input: { readonly id: GateResult["id"]; readonly label: string; readonly value: number | null; readonly samples: number; readonly budget: number; readonly unit: string; readonly stat: string; readonly strictlyBelow: boolean }): GateResult {
  const format = (value: number) => (input.unit === "ms" ? ms(value) : `${value.toFixed(input.unit === "%" ? 2 : 0)}${input.unit === "%" ? "%" : ` ${input.unit}`}`);
  const ok = input.value !== null && (input.strictlyBelow ? input.value < input.budget : input.value <= input.budget);
  return {
    id: input.id,
    label: input.label,
    status: input.value === null ? "pending" : ok ? "pass" : "fail",
    value: input.value === null ? "no samples yet" : `${input.stat} ${format(input.value)} (${input.samples} sample${input.samples === 1 ? "" : "s"})`,
    target: `${input.strictlyBelow ? "<" : "≤"} ${format(input.budget)} ${input.stat}`,
    detail: null,
  };
}

function securityGate(suites: readonly SecuritySuiteResult[] | undefined): GateResult {
  const base = { id: "security" as const, label: "Security scenarios so far", target: "100% pass" };
  if (suites === undefined) return { ...base, status: "not_run", value: "not run", detail: "`npm run dogfood:gate` (without --skip-security) runs the security corpora from the repository" };
  const broken = suites.filter((suite) => suite.error !== null || suite.failed > 0 || suite.passed === 0);
  const passed = suites.reduce((sum, suite) => sum + suite.passed, 0);
  const failed = suites.reduce((sum, suite) => sum + suite.failed, 0);
  const skipped = suites.reduce((sum, suite) => sum + suite.skipped, 0);
  return {
    ...base,
    status: suites.length > 0 && broken.length === 0 ? "pass" : "fail",
    value: `${passed} passed, ${failed} failed, ${skipped} skipped in ${suites.length} suite${suites.length === 1 ? "" : "s"}`,
    detail: broken.length === 0 ? null : broken.map((suite) => `${suite.name}: ${suite.error ?? (suite.failed > 0 ? `${suite.failed} failed` : "no test ran")}`).join("; "),
  };
}

function issuesGate(issues: IssueLogResult | undefined): GateResult {
  const base = { id: "issues" as const, label: "Issue log", target: "every fixed issue has a regression test; no open blocker" };
  if (issues === undefined) return { ...base, status: "not_run", value: "not checked", detail: "`npm run dogfood:gate` checks docs/dogfood/issues.yaml from the repository" };
  const problems = [...issues.problems, ...issues.openBlockers.map((id) => `${id} is an open blocker`)];
  return {
    ...base,
    status: problems.length === 0 ? "pass" : "fail",
    value: `${issues.total} logged, ${issues.open} open`,
    detail: problems.length === 0 ? null : problems.join("; "),
  };
}

function streakDetail(daily: ReadonlyMap<string, DaySummary>, streak: Streak, today: string, budgets: GateBudgets): string | null {
  if (streak.days >= budgets.days) return null;
  const breaker = daily.get(addDays(streak.endsOn, -streak.days));
  const todayNote = streak.endsOn === today ? "" : " (today has no sessions yet)";
  if (!breaker) return `${budgets.days - streak.days} more day${budgets.days - streak.days === 1 ? "" : "s"} needed${todayNote}`;
  return `broken on ${breaker.day}: ${breaker.problems.join("; ")}${todayNote}`;
}

function groupBy<T>(items: readonly T[], key: (item: T) => string): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const k = key(item);
    const group = groups.get(k);
    if (group) group.push(item);
    else groups.set(k, [item]);
  }
  return groups;
}

const percent = (rate: number) => `${(Math.floor(rate * 1000) / 10).toFixed(1)}%`;
const ms = (value: number) => `${Math.round(value)} ms`;

const STATUS_LABEL: Readonly<Record<GateStatus, string>> = { pass: "PASS", fail: "FAIL", pending: "PENDING", not_run: "NOT RUN", info: "INFO" };

/** The report as plain text, for the terminal and the IDE. */
export function formatGateReport(report: GateReport): string {
  const lines = [`Mermaide dogfood gate, ${report.today} (window ${report.window.from} to ${report.window.to})`, ""];
  const width = Math.max(...report.gates.map((gate) => gate.label.length));
  for (const gate of report.gates) {
    lines.push(`  ${STATUS_LABEL[gate.status].padEnd(8)} ${gate.label.padEnd(width)}  ${gate.value}  (target ${gate.target})`);
    if (gate.detail) lines.push(`  ${" ".repeat(8)} ${" ".repeat(width)}  ${gate.detail}`);
  }
  lines.push("", `  Day         Sessions  Crash-free  ${`Rolling ${report.budgets.days}d`.padStart(10)}  Overhead p95  Startup p95  Idle CPU  Held`);
  for (const day of report.days) {
    lines.push(
      `  ${day.day}  ${String(day.sessions).padStart(8)}  ${(day.crashFreeRate === null ? "-" : percent(day.crashFreeRate)).padStart(10)}  ${(day.rollingCrashFreeRate === null ? "-" : percent(day.rollingCrashFreeRate)).padStart(10)}  ${(day.perf.modelOverheadMsP95 === null ? "-" : ms(day.perf.modelOverheadMsP95)).padStart(12)}  ${(day.perf.startupMsP95 === null ? "-" : ms(day.perf.startupMsP95)).padStart(11)}  ${(day.perf.idleCpuPctMean === null ? "-" : `${day.perf.idleCpuPctMean.toFixed(2)}%`).padStart(8)}  ${day.held ? "yes" : `no: ${day.problems.join("; ")}`}`,
    );
  }
  if (report.problemSessions.length > 0) {
    lines.push("", "  Sessions that weren't crash-free:");
    for (const session of report.problemSessions.slice(-20)) lines.push(`    ${dayOf(session.startedMs)} ${session.id} (${session.outcome}): ${session.reasons.join("; ")}`);
  }
  const verdict =
    report.verdict === "passed"
      ? `PASSED: every gate held for ${report.budgets.days} consecutive days.`
      : report.verdict === "failed"
        ? `NOT PASSED: ${report.gates.filter((gate) => gate.status === "fail" || gate.status === "not_run").map((gate) => gate.label).join(", ")} ${report.gates.filter((gate) => gate.status === "fail" || gate.status === "not_run").length === 1 ? "is" : "are"} failing or not run.`
        : `NOT PASSED YET: nothing failed, but ${report.gates.filter((gate) => gate.status === "pending").map((gate) => gate.label).join(", ")} need${report.gates.filter((gate) => gate.status === "pending").length === 1 ? "s" : ""} more data.`;
  lines.push("", verdict);
  return `${lines.join("\n")}\n`;
}
