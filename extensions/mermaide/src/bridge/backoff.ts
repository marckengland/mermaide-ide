/** Restart delays after a Core crash (design, "Failure behavior"): 1 s, 2 s, 4 s, … capped at 30 s. */
export const RESTART_BASE_MS = 1_000;
export const RESTART_MAX_MS = 30_000;
/** A Core that stayed up this long counts as healthy again, so the next crash starts over at 1 s. */
export const STABLE_AFTER_MS = 60_000;

export const restartDelayMs = (attempt: number): number => Math.min(RESTART_BASE_MS * 2 ** (attempt - 1), RESTART_MAX_MS);
