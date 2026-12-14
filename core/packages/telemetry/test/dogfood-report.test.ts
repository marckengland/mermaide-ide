// The dogfood gate's math (task 3.10): session outcomes, the crash-free rate, the rolling
// 14-day window, the consecutive-days streak, and the report text.
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  addDays,
  DEFAULT_GATE_BUDGETS,
  dayOf,
  evaluateGate,
  formatGateReport,
  percentile,
  summarizeSessions,
  type DogfoodSession,
  type GateReport,
  type IssueLogResult,
  type PerfSample,
  type SecuritySuiteResult,
} from "../src/index.ts";

/** Local noon on a calendar day, `back` days before 2026-10-15. */
const at = (back: number, hour = 12): number => new Date(2026, 9, 15 - back, hour).getTime();
const NOW = at(0, 18);
const session = (id: string, startedMs: number, outcome: DogfoodSession["outcome"] = "ok"): DogfoodSession => ({ id, startedMs, outcome, reasons: outcome === "ok" ? [] : [`${outcome} for a test`], coreRuns: 1 });
/** `perDay` clean sessions on each of the `days` days ending `endBack` days ago. */
const cleanDays = (days: number, perDay = 1, endBack = 0): DogfoodSession[] =>
  Array.from({ length: days }, (_, day) => Array.from({ length: perDay }, (_, n) => session(`s${day + endBack}-${n}`, at(day + endBack, 9 + (n % 8))))).flat();
const goodSamples = (days: number): PerfSample[] =>
  Array.from({ length: days }, (_, day) => [
    { tsMs: at(day), metric: "startup_ms" as const, value: 600 },
    { tsMs: at(day), metric: "model_overhead_ms" as const, value: 8 },
    { tsMs: at(day), metric: "idle_cpu_pct" as const, value: 0.05 },
    { tsMs: at(day), metric: "rss_mb" as const, value: 180 },
  ]).flat();
const security: SecuritySuiteResult[] = [{ name: "sandbox escape corpus", files: ["x.test.ts"], passed: 30, failed: 0, skipped: 2, error: null }];
const issues: IssueLogResult = { problems: [], total: 0, open: 0, openBlockers: [] };
const gate = (report: GateReport, id: string) => report.gates.find((g) => g.id === id);

describe("sessions", () => {
  it("groups Core runs and IDE records by session, with crashed over errored over ok", () => {
    const sessions = summarizeSessions({
      runs: [
        { id: "run_a", sessionId: "win-1", startedMs: at(0, 9), outcome: "crashed", detail: "unclean exit" },
        { id: "run_b", sessionId: "win-1", startedMs: at(0, 10), outcome: "clean", detail: null },
        { id: "run_c", sessionId: "win-2", startedMs: at(0, 11), outcome: "clean", detail: null },
        { id: "run_d", sessionId: "run_d", startedMs: at(0, 12), outcome: "running", detail: null },
      ],
      events: [
        { tsMs: at(0, 11), sessionId: "win-2", kind: "turn_internal_error", detail: "Internal error: boom" },
        { tsMs: at(0, 12), sessionId: "run_d", kind: "turn_external_error", detail: "The provider is overloaded" },
      ],
      ide: [
        { atMs: at(0, 8), sessionId: "win-1", kind: "window_start", detail: "" },
        { atMs: at(0, 13), sessionId: "win-3", kind: "window_start", detail: "" },
        { atMs: at(0, 13), sessionId: "win-3", kind: "core_exit", detail: "killed by SIGSEGV" },
        { atMs: at(0, 14), sessionId: "win-4", kind: "extension_error", detail: "activate failed" },
      ],
    });
    expect(sessions.map((s) => [s.id, s.outcome, s.coreRuns])).toEqual([
      ["win-1", "crashed", 2],
      ["win-2", "errored", 1],
      ["run_d", "ok", 1],
      ["win-3", "crashed", 0],
      ["win-4", "errored", 0],
    ]);
    // The session starts when the window did, not when its first Core did.
    expect(sessions[0]?.startedMs).toBe(at(0, 8));
    expect(sessions[0]?.reasons).toEqual(["Core run run_a crashed: unclean exit"]);
    expect(sessions[1]?.reasons).toEqual(["turn internal error: Internal error: boom"]);
  });
});

describe("calendar and stats helpers", () => {
  it("adds days on the calendar, across months and DST changes", () => {
    expect(addDays("2026-03-07", 2)).toBe("2026-03-09");
    expect(addDays("2026-11-01", -1)).toBe("2026-10-31");
    expect(addDays("2026-01-01", -1)).toBe("2025-12-31");
    expect(dayOf(new Date(2026, 9, 15, 23, 59).getTime())).toBe("2026-10-15");
  });

  it("uses the nearest-rank p95", () => {
    expect(percentile([], 0.95)).toBeNull();
    expect(percentile([5], 0.95)).toBe(5);
    expect(percentile(Array.from({ length: 100 }, (_, i) => i + 1), 0.95)).toBe(95);
    expect(percentile(Array.from({ length: 20 }, (_, i) => i + 1), 0.95)).toBe(19);
  });
});

describe("the gate", () => {
  it("with no data, reports pending with 0 of 14 days, never passed", () => {
    const report = evaluateGate({ sessions: [], samples: [], nowMs: NOW, security, issues });
    expect(report.verdict).toBe("pending");
    expect(report.passed).toBe(false);
    expect(gate(report, "crash_free")?.status).toBe("pending");
    expect(gate(report, "model_overhead")?.status).toBe("pending");
    expect(gate(report, "streak")).toMatchObject({ status: "pending", value: "0 of 14 days" });
    expect(report.window).toEqual({ from: "2026-10-01", to: "2026-10-14" });
  });

  it("passes after 14 consecutive clean days within every budget", () => {
    const report = evaluateGate({ sessions: cleanDays(14, 3), samples: goodSamples(14), nowMs: NOW, security, issues });
    expect(report.streak).toEqual({ days: 14, endsOn: "2026-10-15" });
    expect(report.gates.map((g) => [g.id, g.status])).toEqual([
      ["crash_free", "pass"],
      ["startup", "pass"],
      ["model_overhead", "pass"],
      ["idle_cpu", "pass"],
      ["idle_rss", "info"],
      ["security", "pass"],
      ["issues", "pass"],
      ["streak", "pass"],
    ]);
    expect(report.verdict).toBe("passed");
    expect(report.window).toEqual({ from: "2026-10-02", to: "2026-10-15" });
    expect(report.days).toHaveLength(14);
  });

  it("13 days isn't enough, and security or the issue log left out means not passed", () => {
    expect(evaluateGate({ sessions: cleanDays(13), samples: goodSamples(13), nowMs: NOW, security, issues })).toMatchObject({ verdict: "pending", streak: { days: 13 } });
    const unchecked = evaluateGate({ sessions: cleanDays(14), samples: goodSamples(14), nowMs: NOW });
    expect(unchecked.verdict).toBe("failed");
    expect(gate(unchecked, "security")?.status).toBe("not_run");
    expect(gate(unchecked, "issues")?.status).toBe("not_run");
  });

  it("counts from yesterday while today has no sessions yet", () => {
    const report = evaluateGate({ sessions: cleanDays(14, 1, 1), samples: [], nowMs: NOW, security, issues });
    expect(report.streak).toEqual({ days: 14, endsOn: "2026-10-14" });
    expect(report.window).toEqual({ from: "2026-10-01", to: "2026-10-14" });
    expect(report.verdict).toBe("pending"); // perf has no samples yet
  });

  it("a day without use breaks the streak", () => {
    const sessions = cleanDays(20).filter((s) => dayOf(s.startedMs) !== "2026-10-10");
    const report = evaluateGate({ sessions, samples: goodSamples(20), nowMs: NOW, security, issues });
    expect(report.streak.days).toBe(5);
    expect(gate(report, "streak")?.detail).toBe("broken on 2026-10-10: no sessions (not used)");
  });

  it("judges the crash-free rate over the rolling window: 1 crash in 200 sessions holds, 1 in 199 doesn't", () => {
    // 14 days of sessions; one crash on day 5.
    const build = (total: number) => {
      const sessions = Array.from({ length: total }, (_, n) => session(`s${n}`, at(n % 14, 8 + (n % 10))));
      const crashedIndex = sessions.findIndex((s) => dayOf(s.startedMs) === "2026-10-06");
      return sessions.map((s, n) => (n === crashedIndex ? { ...s, outcome: "crashed" as const } : s));
    };
    const holds = evaluateGate({ sessions: build(200), samples: goodSamples(14), nowMs: NOW, security, issues });
    expect(gate(holds, "crash_free")).toMatchObject({ status: "pass", value: "99.5% of 200 sessions" });
    const fails = evaluateGate({ sessions: build(199), samples: goodSamples(14), nowMs: NOW, security, issues });
    expect(gate(fails, "crash_free")).toMatchObject({ status: "fail", value: "99.4% of 199 sessions" });
    expect(fails.verdict).toBe("failed");
    // The crash is in the window of every day from 2026-10-06 on, so none of them held.
    expect(fails.streak.days).toBe(0);
    expect(fails.problemSessions.map((s) => s.outcome)).toEqual(["crashed"]);
  });

  it("an old crash leaves the rolling window and the streak recovers", () => {
    const sessions = [...cleanDays(30), session("old", at(20, 7), "crashed")];
    const report = evaluateGate({ sessions, samples: goodSamples(30), nowMs: NOW, security, issues });
    // The crash on 2026-09-25 is in the windows up to 2026-10-08; the days after held.
    expect(report.streak.days).toBe(7);
    expect(gate(report, "crash_free")).toMatchObject({ status: "pass", value: "100.0% of 14 sessions" });
  });

  it("fails a perf budget at p95, and doesn't pass a day whose rolling perf broke it", () => {
    const slow: PerfSample[] = Array.from({ length: 20 }, (_, n) => ({ tsMs: at(0), metric: "model_overhead_ms" as const, value: n < 18 ? 10 : 80 }));
    const ok = evaluateGate({ sessions: cleanDays(14), samples: [...goodSamples(14), ...slow.slice(0, 19)], nowMs: NOW, security, issues });
    expect(gate(ok, "model_overhead")?.status).toBe("pass");
    const report = evaluateGate({ sessions: cleanDays(14), samples: [...goodSamples(14), ...slow, ...slow], nowMs: NOW, security, issues });
    expect(gate(report, "model_overhead")).toMatchObject({ status: "fail", target: "< 50 ms p95" });
    expect(report.streak.days).toBe(0);
    const startup = evaluateGate({ sessions: cleanDays(1), samples: [{ tsMs: at(0), metric: "startup_ms", value: 2000 }], nowMs: NOW, security, issues });
    expect(gate(startup, "startup")?.status).toBe("fail");
  });

  it("fails on a broken security suite, an issue log problem, or an open blocker", () => {
    const base = { sessions: cleanDays(14), samples: goodSamples(14), nowMs: NOW };
    const broken = evaluateGate({ ...base, security: [...security, { name: "redaction corpus", files: [], passed: 0, failed: 0, skipped: 0, error: "vitest didn't start" }], issues });
    expect(gate(broken, "security")).toMatchObject({ status: "fail", detail: "redaction corpus: vitest didn't start" });
    const noTests = evaluateGate({ ...base, security: [{ ...security[0]!, passed: 0, skipped: 32 }], issues });
    expect(gate(noTests, "security")?.status).toBe("fail");
    const log = evaluateGate({ ...base, security, issues: { problems: ["DF-0001: fixed, but has no regression test"], total: 1, open: 0, openBlockers: [] } });
    expect(gate(log, "issues")?.status).toBe("fail");
    const blocker = evaluateGate({ ...base, security, issues: { problems: [], total: 1, open: 1, openBlockers: ["DF-0002"] } });
    expect(gate(blocker, "issues")).toMatchObject({ status: "fail", detail: "DF-0002 is an open blocker" });
  });

  it("formats a report with each gate, the day table, and the verdict", () => {
    const sessions = [...cleanDays(3), session("win-x", at(1, 15), "crashed")];
    const text = formatGateReport(evaluateGate({ sessions, samples: goodSamples(3), nowMs: NOW, security, issues }));
    expect(text).toContain("Mermaide dogfood gate, 2026-10-15 (window 2026-10-02 to 2026-10-15)");
    expect(text).toMatch(/FAIL {5}Crash-free sessions +75\.0% of 4 sessions {2}\(target ≥ 99\.5% over 14 days\)/);
    expect(text).toMatch(/PENDING +Consecutive days held +0 of 14 days/);
    expect(text).toMatch(/2026-10-14 +2 +50\.0% +66\.6% +8 ms +600 ms +0\.05% +no: rolling crash-free 66\.6% < 99\.5%/);
    expect(text).toContain("2026-10-14 win-x (crashed): crashed for a test");
    expect(text.trimEnd().split("\n").at(-1)).toBe("NOT PASSED: Crash-free sessions is failing or not run.");
    const pending = formatGateReport(evaluateGate({ sessions: [], samples: [], nowMs: NOW, security, issues }));
    expect(pending.trimEnd().split("\n").at(-1)).toBe("NOT PASSED YET: nothing failed, but Crash-free sessions, Core startup (handshake), Overhead per model call, Idle CPU, Consecutive days held need more data.");
  });

  it("the defaults are design.md's numbers", () => {
    expect(DEFAULT_GATE_BUDGETS).toEqual({ crashFreeRate: 0.995, days: 14, startupMsP95: 2000, modelOverheadMsP95: 50, idleCpuPctMean: 1, idleRssMbP95: null });
  });

  it("property: one more crashed session never raises the rate or lengthens the streak", () => {
    const anySession = fc.record({ back: fc.integer({ min: 0, max: 30 }), hour: fc.integer({ min: 0, max: 23 }), outcome: fc.constantFrom("ok", "ok", "ok", "errored", "crashed") });
    fc.assert(
      fc.property(fc.array(anySession, { maxLength: 60 }), fc.integer({ min: 0, max: 30 }), (drafts, crashBack) => {
        const sessions = drafts.map((d, n) => session(`s${n}`, at(d.back, d.hour), d.outcome as DogfoodSession["outcome"]));
        const before = evaluateGate({ sessions, samples: [], nowMs: NOW, security, issues });
        const after = evaluateGate({ sessions: [...sessions, session("crash", at(crashBack, 1), "crashed")], samples: [], nowMs: NOW, security, issues });
        const rate = (r: GateReport) => r.days.at(-1)?.rollingCrashFreeRate ?? 1;
        // A crash today can move the window's end to today; compare days that held instead.
        expect(after.streak.days <= before.streak.days || after.streak.endsOn !== before.streak.endsOn).toBe(true);
        if (after.window.to === before.window.to) expect(rate(after)).toBeLessThanOrEqual(rate(before));
        for (const day of after.days) {
          const earlier = before.days.find((d) => d.day === day.day);
          if (earlier && !earlier.held) expect(day.held).toBe(false);
        }
      }),
    );
  });
});
