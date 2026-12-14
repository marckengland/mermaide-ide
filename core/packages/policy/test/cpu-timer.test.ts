// The performance tests' CPU timer (cpu-timer.ts), against a simulated clock: time advances only
// when the "work" or a clock read spends it, and the clock reports it in coarse steps, as a
// thread CPU clock does on some Linux CI hosts.
import { describe, expect, it } from "vitest";
import { clockResolution, createCpuTimer, ratio } from "./cpu-timer.ts";

/** A simulated machine: `now` is the true time, the clock shows it rounded down to `stepMs`, and each read costs `readMs`. */
function machine(stepMs: number, readMs = 0.001) {
  let now = 0;
  return {
    clock: () => {
      now += readMs;
      return Math.floor(now / stepMs) * stepMs;
    },
    work: (ms: number) => () => {
      now += ms;
    },
  };
}

const within = (actual: number, expected: number, tolerance: number) => expect(Math.abs(actual - expected) / expected, `${actual} against ${expected}`).toBeLessThan(tolerance);

describe("the CPU timer", () => {
  it("measures calls far shorter than a 4 ms clock step accurately", () => {
    const { clock, work } = machine(4);
    const timer = createCpuTimer({ clock });
    expect(timer.resolutionMs).toBe(4);
    expect(timer.roundMs).toBe(200);
    // Each call also spends one clock read (0.001 ms), which the timer counts as part of it.
    const { first, second, rounds } = timer.msPerCall(work(0.05), work(0.4), 7);
    expect(rounds).toBe(2);
    within(first, 0.051, 0.03);
    within(second, 0.401, 0.03);
    within(ratio(second, first, "ratio"), 0.401 / 0.051, 0.05);
  });

  it("keeps the 20 ms minimum and every round on a fine clock", () => {
    const { clock, work } = machine(0.001, 0.0001);
    const timer = createCpuTimer({ clock });
    expect(timer.resolutionMs).toBeCloseTo(0.001, 6);
    expect(timer.roundMs).toBe(20);
    const { first, rounds } = timer.msPerCall(work(0.3), work(3), 7);
    expect(rounds).toBe(7);
    within(first, 0.3001, 0.01);
  });

  it("detects a clock's step, and fails on one that doesn't move forward", () => {
    expect(clockResolution(machine(4).clock)).toBe(4);
    let reads = 0;
    expect(() => clockResolution(() => (reads++ % 2 === 0 ? 10 : 5))).toThrow(/only move forward/);
  });

  it("refuses to divide by a zero or non-finite time", () => {
    expect(() => ratio(3.83, 0, "64 KiB against 8 KiB")).toThrow(/64 KiB against 8 KiB: can't divide 3.83 ms by 0 ms/);
    expect(() => ratio(1, Number.NaN, "x")).toThrow(/positive, finite/);
    expect(() => ratio(Number.POSITIVE_INFINITY, 1, "x")).toThrow(/positive, finite/);
    expect(ratio(6, 3, "x")).toBe(2);
  });
});
