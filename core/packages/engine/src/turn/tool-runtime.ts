// Copyright 2025 OpenAI
// SPDX-License-Identifier: Apache-2.0
// Ported from: openai/codex@e72da2b53805894878023d01949a25a082e0a5cb codex-rs/core/src/tools/parallel.rs
//
// Modified by the Mermaide contributors: translated from Rust to TypeScript. Taken from
// parallel.rs: the read/write gate (parallel calls share the read side, the rest take the
// write side), the abort handling (a call that already finished keeps its result, otherwise
// it gets a synthetic "aborted" output), and the abort messages. Taken from
// codex-rs/core/src/tasks/mod.rs and context/turn_aborted.rs at the same commit: the 100 ms
// graceful interruption window and the <turn_aborted> history marker, with its guidance
// reworded for Mermaide ("background processes" instead of "unified exec processes").
// Added for Mermaide: a write-ahead hook before each call starts, per-tool timeouts, and
// the process cap.

import type { HistoryMessage } from "@mermaide/protocol";
import { RwLock, Semaphore, type Release } from "./concurrency.ts";
import { runsInParallel, type Tool, type ToolContext } from "./tools.ts";

/** How long an aborted call gets to finish on its own before it's reported as aborted. */
export const GRACEFUL_INTERRUPTION_TIMEOUT_MS = 100;

export const TURN_ABORTED_GUIDANCE =
  "The user interrupted the previous turn on purpose. Any background processes may still be running. If any tools/commands were aborted, they may have partially executed.";

/** Written to history, durably, before the turn reports that it was interrupted. */
export const interruptMarker = (): HistoryMessage => ({
  role: "user",
  content: [{ type: "text", text: `<turn_aborted>\n${TURN_ABORTED_GUIDANCE}\n</turn_aborted>` }],
});

const formatSeconds = (ms: number): string => Math.max(ms / 1000, 0.1).toFixed(1);

export const abortMessage = (tool: Pick<Tool, "usesProcess"> | undefined, elapsedMs: number): string =>
  tool?.usesProcess ? `Wall time: ${formatSeconds(elapsedMs)} seconds\naborted by user` : `aborted by user after ${formatSeconds(elapsedMs)}s`;

export const timeoutMessage = (timeoutMs: number): string =>
  `Tool timed out after ${timeoutMs < 1000 ? `${timeoutMs}ms` : `${formatSeconds(timeoutMs)}s`}. It may have partly run.`;

/** How long a timed-out or aborted tool may keep its gate and process slot while it winds down. */
export const ORPHAN_RELEASE_MS = 30_000;

export type CallOutcome =
  | { readonly kind: "completed"; readonly output: string; readonly isError: boolean; readonly editedFiles: readonly string[]; readonly sourcePath?: string }
  | { readonly kind: "aborted"; readonly output: string; readonly started: boolean }
  /** The admission step kept it from running and saved why (a PreToolUse denial or ask, a failed checkpoint). */
  | { readonly kind: "held" };

export interface Invocation {
  readonly tool: Tool | undefined;
  readonly name: string;
  readonly args: unknown;
  readonly context: Omit<ToolContext, "signal">;
}

type Raced<T> = { readonly kind: "done"; readonly value: T } | { readonly kind: "aborted" } | { readonly kind: "timeout" };

function race<T>(promise: Promise<T>, signal: AbortSignal, timeoutMs?: number): Promise<Raced<T>> {
  return new Promise<Raced<T>>((resolve, reject) => {
    const timer = timeoutMs === undefined ? undefined : setTimeout(() => finish({ kind: "timeout" }), timeoutMs);
    const onAbort = () => finish({ kind: "aborted" });
    const finish = (value: Raced<T>) => {
      if (timer) clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      resolve(value);
    };
    if (signal.aborted) return finish({ kind: "aborted" });
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => finish({ kind: "done", value }),
      (error: unknown) => {
        if (timer) clearTimeout(timer);
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

/** Wait for an acquisition, but give up (and hand the permit straight back) if the turn aborts first. */
async function acquireUnlessAborted(acquisition: Promise<Release>, signal: AbortSignal): Promise<Release | undefined> {
  const raced = await race(acquisition, signal);
  if (raced.kind === "done") return raced.value;
  void acquisition.then((release) => release());
  return undefined;
}

/**
 * Runs one step's tool calls. Start every call in model order and await them together:
 * the gate keeps side-effecting calls exclusive and in order, and results come back in order.
 */
export class ToolCallRuntime {
  readonly #lock = new RwLock();
  readonly #processSlots: Semaphore;
  readonly #signal: AbortSignal;
  readonly #clock: () => number;
  /** Final synchronous admission after process-slot waits. False holds the call; otherwise persist running. */
  readonly #beforeRun: (invocation: Invocation) => boolean | void;
  /**
   * Called once the gate admits a call, before its process slot and `beforeRun`: the pipeline's
   * PreToolUse and checkpoint steps, right before the call runs. False: the call doesn't run,
   * and `admit` has saved why.
   */
  readonly #admit: ((invocation: Invocation) => Promise<boolean>) | undefined;

  constructor(options: {
    readonly signal: AbortSignal;
    readonly processSlots: Semaphore;
    readonly clock: () => number;
    readonly beforeRun: (invocation: Invocation) => boolean | void;
    readonly admit?: (invocation: Invocation) => Promise<boolean>;
  }) {
    this.#signal = options.signal;
    this.#processSlots = options.processSlots;
    this.#clock = options.clock;
    this.#beforeRun = options.beforeRun;
    this.#admit = options.admit;
  }

  async run(invocation: Invocation): Promise<CallOutcome> {
    const { tool } = invocation;
    const startedAt = this.#clock();
    if (!tool) return { kind: "completed", output: `Unknown tool: ${invocation.name}`, isError: true, editedFiles: [] };

    const gate = await acquireUnlessAborted(runsInParallel(tool) ? this.#lock.read() : this.#lock.write(), this.#signal);
    if (!gate) return { kind: "aborted", output: abortMessage(tool, this.#clock() - startedAt), started: false };
    if (this.#admit) {
      let admitted: boolean;
      try {
        admitted = await this.#admit(invocation);
      } catch (error) {
        gate();
        throw error;
      }
      if (!admitted) {
        gate();
        return { kind: "held" };
      }
      if (this.#signal.aborted) {
        gate();
        return { kind: "aborted", output: abortMessage(tool, this.#clock() - startedAt), started: false };
      }
    }
    let slot: Release | undefined;
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      slot?.();
      gate();
    };
    try {
      if (tool.usesProcess) {
        slot = await acquireUnlessAborted(this.#processSlots.acquire(), this.#signal);
        if (!slot) {
          release();
          return { kind: "aborted", output: abortMessage(tool, this.#clock() - startedAt), started: false };
        }
      }
      if (this.#beforeRun(invocation) === false) { release(); return { kind: "held" }; }
    } catch (error) {
      release();
      throw error;
    }

    const own = new AbortController();
    const forward = () => own.abort(this.#signal.reason);
    this.#signal.addEventListener("abort", forward, { once: true });
    const running = Promise.resolve()
      .then(() => tool.run(invocation.args, { ...invocation.context, signal: own.signal }))
      .then(
        (result): CallOutcome => ({ kind: "completed", output: result.output, isError: result.isError ?? false, editedFiles: result.editedFiles ?? [], ...(result.sourcePath === undefined ? {} : { sourcePath: result.sourcePath }) }),
        (error: unknown): CallOutcome => {
          invocation.context.shellReview?.block();
          return { kind: "completed", output: error instanceof Error ? error.message : String(error), isError: true, editedFiles: [] };
        },
      );
    // The gate and the process slot are held until the tool really stops, not just until we
    // stop waiting for it, so a tool that ignores cancellation can't break the process cap or
    // run alongside the next side-effect call. A tool that never stops is let go after
    // ORPHAN_RELEASE_MS so it can't wedge the Core; the process layer (A7) kills its process group.
    const settle = () => {
      this.#signal.removeEventListener("abort", forward);
      release();
    };
    const orphan = () => {
      const timer = setTimeout(settle, ORPHAN_RELEASE_MS);
      timer.unref();
      void running.finally(() => {
        clearTimeout(timer);
        settle();
      });
    };

    const first = await race(running, this.#signal, tool.timeoutMs);
    if (first.kind === "done") {
      settle();
      return first.value;
    }
    if (first.kind === "timeout") {
      invocation.context.shellReview?.block();
      own.abort(new Error(timeoutMessage(tool.timeoutMs)));
      orphan();
      return { kind: "completed", output: timeoutMessage(tool.timeoutMs), isError: true, editedFiles: [] };
    }
    // Aborted: a call that finishes within the grace window keeps its real result.
    const graceful = await race(running, new AbortController().signal, GRACEFUL_INTERRUPTION_TIMEOUT_MS);
    if (graceful.kind === "done") {
      settle();
      return graceful.value;
    }
    orphan();
    return { kind: "aborted", output: abortMessage(tool, this.#clock() - startedAt), started: true };
  }
}
