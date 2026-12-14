// CPU timing for the redaction performance tests (redact.test.ts). A thread's CPU clock can tick
// coarsely (whole scheduler ticks of 4 ms on some Linux CI hosts), so a short call can measure
// 0 ms and a ratio against it Infinity. Each measurement here runs its call repeatedly until the
// clock has moved by a minimum amount, many ticks of the clock's detected step, and divides.

/** A monotonic clock reading, in milliseconds. */
export type Clock = () => number;

/** This thread's CPU time so far, in milliseconds. */
export const threadCpuMs: Clock = () => {
  const { user, system } = process.threadCpuUsage();
  return (user + system) / 1000;
};

/** How many reads `clockResolution` waits for the clock to change before giving up. */
const MAX_READS = 10_000_000;

/** The clock's step in milliseconds: the smallest change between consecutive distinct readings, over `samples` changes. */
export function clockResolution(clock: Clock, samples = 5): number {
  let least = Number.POSITIVE_INFINITY;
  for (let sample = 0; sample < samples; sample++) {
    const from = clock();
    let to = from;
    for (let reads = 0; to === from; reads++) {
      if (reads >= MAX_READS) throw new Error(`the clock did not advance in ${MAX_READS} reads`);
      to = clock();
    }
    if (!(to > from)) throw new Error(`the clock went from ${from} to ${to}: it must only move forward`);
    least = Math.min(least, to - from);
  }
  return least;
}

/** `numerator / denominator`, failing with a message naming `what` rather than returning Infinity or NaN. */
export function ratio(numerator: number, denominator: number, what: string): number {
  if (!(denominator > 0) || !Number.isFinite(denominator) || !Number.isFinite(numerator)) {
    throw new Error(`${what}: can't divide ${numerator} ms by ${denominator} ms; a measurement must be a positive, finite time`);
  }
  return numerator / denominator;
}

export interface CpuTimerOptions {
  readonly clock: Clock;
  /** A measured round lasts at least this long... */
  readonly minimumMs?: number;
  /** ...and at least this many steps of the clock, so a step's error is a small part of it. */
  readonly minimumTicks?: number;
  /** A measurement stops starting new rounds after this much time, so a regression fails in seconds rather than minutes. */
  readonly capMs?: number;
}

export interface CpuTimer {
  /** The clock's detected step. */
  readonly resolutionMs: number;
  /** How long every round lasts at least: `minimumMs` or `minimumTicks` steps, whichever is longer. */
  readonly roundMs: number;
  /**
   * Milliseconds per call of each function: the fastest of up to `rounds` rounds, alternating
   * between the functions so anything that slows the machine for a while slows them alike. Each
   * round repeats its call until `roundMs` has passed and divides by the calls made. Where the
   * clock is coarse enough to lengthen rounds past `minimumMs`, there are proportionally fewer of
   * them (at least two), so a measurement takes about as long as on a fine clock.
   */
  readonly msPerCall: (first: () => unknown, second: () => unknown, rounds: number) => { readonly first: number; readonly second: number; readonly rounds: number };
}

export function createCpuTimer({ clock, minimumMs = 20, minimumTicks = 50, capMs = 10_000 }: CpuTimerOptions): CpuTimer {
  const resolutionMs = clockResolution(clock);
  const roundMs = Math.max(minimumMs, minimumTicks * resolutionMs);
  const round = (run: () => unknown): number => {
    const started = clock();
    let now = started;
    let calls = 0;
    do {
      run();
      calls++;
      now = clock();
    } while (now - started < roundMs);
    return ratio(now - started, calls, "a round's time per call");
  };
  return {
    resolutionMs,
    roundMs,
    msPerCall: (first, second, rounds) => {
      const scaled = Math.max(2, Math.min(rounds, Math.ceil((rounds * minimumMs) / roundMs)));
      const began = clock();
      let a = Number.POSITIVE_INFINITY;
      let b = Number.POSITIVE_INFINITY;
      let done = 0;
      while (done < scaled && (done === 0 || clock() - began < capMs)) {
        a = Math.min(a, round(first));
        b = Math.min(b, round(second));
        done++;
      }
      return { first: a, second: b, rounds: done };
    },
  };
}
