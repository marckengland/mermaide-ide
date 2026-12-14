import { describe, expect, it } from "vitest";
import {
  abortableDelay,
  canTransition,
  isRetryableProviderErrorStep,
  providerRetryDelayMs,
  RwLock,
  Semaphore,
  type StepResult,
} from "../src/index.ts";

describe("RwLock", () => {
  it("lets readers share, makes writers exclusive, and grants in arrival order", async () => {
    const lock = new RwLock();
    const log: string[] = [];
    const r1 = await lock.read();
    const r2 = await lock.read();
    const w = lock.write().then((release) => {
      log.push("write");
      return release;
    });
    const r3 = lock.read().then((release) => {
      log.push("read3");
      return release;
    });
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(log).toEqual([]);
    r1();
    r2();
    const releaseWrite = await w;
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(log).toEqual(["write"]);
    releaseWrite();
    releaseWrite();
    (await r3)();
    expect(log).toEqual(["write", "read3"]);
  });
});

describe("Semaphore", () => {
  it("hands permits to waiters in arrival order and ignores double release", async () => {
    const semaphore = new Semaphore(1);
    const first = semaphore.tryAcquire();
    expect(first).toBeDefined();
    expect(semaphore.tryAcquire()).toBeUndefined();
    const order: string[] = [];
    const waiters = ["a", "b", "c"].map((name) => semaphore.acquire().then((release) => (order.push(name), release)));
    first?.();
    first?.();
    for (const waiter of waiters) (await waiter)();
    expect(order).toEqual(["a", "b", "c"]);
    expect(semaphore.available).toBe(1);
    expect(() => new Semaphore(0)).toThrow(RangeError);
  });
});

describe("recovery ladder helpers", () => {
  it("backs off 1s, 2s, 4s, 8s, then caps at 15s", () => {
    expect([1, 2, 3, 4, 5, 6].map(providerRetryDelayMs)).toEqual([1000, 2000, 4000, 8000, 15000, 15000]);
  });

  it("retries only retryable errors that produced nothing", () => {
    const errored = (overrides: Partial<Extract<StepResult, { kind: "errored" }>>): StepResult => ({
      kind: "errored",
      text: "",
      reasoning: [],
      toolCalls: [],
      error: { class: "server", retryable: true, message: "503" },
      ...overrides,
    });
    expect(isRetryableProviderErrorStep(errored({}))).toBe(true);
    expect(isRetryableProviderErrorStep(errored({ text: "x" }))).toBe(false);
    expect(isRetryableProviderErrorStep(errored({ toolCalls: [{ callId: "c", name: "n", args: {} }] }))).toBe(false);
    expect(isRetryableProviderErrorStep(errored({ error: { class: "auth", retryable: true, message: "401" } }))).toBe(false);
    expect(isRetryableProviderErrorStep(errored({ error: { class: "server", retryable: false, message: "400" } }))).toBe(false);
    expect(isRetryableProviderErrorStep({ kind: "finished", text: "", reasoning: [], toolCalls: [], finish: "stop" })).toBe(false);
  });

  it("abortableDelay rejects as soon as the signal aborts", async () => {
    const controller = new AbortController();
    const waiting = abortableDelay(60_000, controller.signal);
    controller.abort(new Error("stop"));
    await expect(waiting).rejects.toThrow("stop");
  });
});

describe("turn transitions", () => {
  it("allow exactly the design diagram's edges plus the documented recovery edges", () => {
    const all = ["queued", "preparing", "calling_model", "running_tools", "awaiting_user", "awaiting_review", "completed", "failed", "interrupted"] as const;
    const allowed = all.flatMap((from) => all.filter((to) => canTransition(from, to)).map((to) => `${from}→${to}`));
    expect(allowed.sort()).toEqual(
      [
        // The design diagram.
        "queued→preparing",
        "preparing→calling_model",
        "calling_model→running_tools",
        "calling_model→completed",
        "running_tools→calling_model",
        "running_tools→awaiting_user",
        "awaiting_user→running_tools",
        "calling_model→awaiting_review",
        "awaiting_review→completed",
        "calling_model→failed",
        "running_tools→interrupted",
        "calling_model→interrupted",
        "interrupted→preparing",
        // Recovery re-entry, max-tokens nudges, and compaction retries start another step in place.
        "calling_model→calling_model",
        "running_tools→running_tools",
        // Resume after a crash finishes the saved tool calls first.
        "preparing→running_tools",
        // Aborts and failures from states the diagram leaves implicit.
        "queued→interrupted",
        "queued→failed",
        "preparing→interrupted",
        "preparing→failed",
        "awaiting_user→interrupted",
        "running_tools→failed",
      ].sort(),
    );
  });
});
