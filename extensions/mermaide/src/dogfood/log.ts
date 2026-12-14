import { randomUUID } from "node:crypto";
import { appendFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import type { CoreState } from "@mermaide/protocol";
import { ALREADY_RUNNING_REASON } from "../bridge/supervisor.ts";

/**
 * The IDE's side of the local dogfood record (task 3.10): one JSON line per event in
 * `<Core data dir>/dogfood/ide.jsonl`, next to the Core's dogfood.db. The gate check
 * (`npm run dogfood:gate`, `mermaide dogfood`) reads both. Nothing leaves the machine.
 *
 * A dogfood session is this window's life. The Core gets its id as MERMAIDE_DOGFOOD_SESSION,
 * so every Core the window starts (restarts included) belongs to it. What the IDE sees that
 * the Core can't record itself goes here: the Core exiting unexpectedly (the bridge restarts it
 * with backoff), the bridge giving up, and errors in this extension's own code.
 *
 * The kinds match `IdeEventKind` in @mermaide/telemetry, which parses this file.
 */
export type IdeEventKind = "window_start" | "window_end" | "core_exit" | "core_failed" | "extension_error";

const DETAIL_CHARS = 500;

/** The Core's data dir, chosen the way the Core chooses it: MERMAIDE_CORE_DATA_DIR, else ~/.mermaide/data. */
export const coreDataDir = (env: NodeJS.ProcessEnv, home: string): string => env.MERMAIDE_CORE_DATA_DIR || join(home, ".mermaide", "data");
export const ideLogPath = (dataDir: string): string => join(dataDir, "dogfood", "ide.jsonl");

export class DogfoodLog {
  readonly sessionId: string;
  readonly #path: string | undefined;
  readonly #now: () => number;
  readonly #onError: (message: string) => void;
  #failedWrites = 0;

  /** Without a `path`, recording is off and every call is a no-op. */
  constructor(options: { readonly path: string | undefined; readonly now?: () => number; readonly sessionId?: string; readonly onError?: (message: string) => void }) {
    this.#path = options.path;
    this.#now = options.now ?? Date.now;
    this.sessionId = options.sessionId ?? `win_${randomUUID()}`;
    this.#onError = options.onError ?? (() => undefined);
  }

  get enabled(): boolean {
    return this.#path !== undefined;
  }

  record(kind: IdeEventKind, detail = ""): void {
    const path = this.#path;
    if (!path) return;
    const line = JSON.stringify({ v: 1, at: this.#now(), session: this.sessionId, kind, detail: detail.length > DETAIL_CHARS ? `${detail.slice(0, DETAIL_CHARS - 1)}…` : detail });
    try {
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
      appendFileSync(path, `${line}\n`, { mode: 0o600 });
    } catch (error) {
      // Recording must never get in the way; say so once, in the log.
      if (this.#failedWrites++ === 0) this.#onError(`[dogfood] couldn't write ${path}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /**
   * Follow the bridge's Core state. `restarting` means the Core exited while nobody asked it to
   * (a crash, a kill, or a handshake timeout); `failed` means the bridge gave up on it. Another
   * window's Core already serving this folder isn't a Mermaide failure, so it isn't recorded.
   */
  observeCoreState(state: CoreState): void {
    if (state.kind === "restarting") this.record("core_exit", `${state.reason} (restart attempt ${state.attempt})`);
    else if (state.kind === "failed" && state.reason !== ALREADY_RUNNING_REASON) this.record("core_failed", state.reason);
  }

  /** An error in this extension's own code. */
  error(where: string, error: unknown): void {
    this.record("extension_error", `${where}: ${error instanceof Error ? `${error.name}: ${error.message}` : String(error)}`);
  }
}

/** Where uncaught errors of the extension host can be observed (`process` in the IDE). */
export interface ErrorSource {
  on(event: "uncaughtExceptionMonitor" | "unhandledRejection", listener: (error: unknown) => void): unknown;
  off(event: "uncaughtExceptionMonitor" | "unhandledRejection", listener: (error: unknown) => void): unknown;
}

/**
 * Record uncaught errors whose stack runs through this extension's files. The extension host is
 * shared with other extensions, so errors from their code are left alone. It observes only:
 * `uncaughtExceptionMonitor` doesn't change how the error is handled, and the extension host
 * already has its own `unhandledRejection` handler. Returns the function that stops watching.
 */
export function watchExtensionErrors(input: { readonly log: DogfoodLog; readonly extensionPath: string; readonly source?: ErrorSource }): () => void {
  const source: ErrorSource = input.source ?? process;
  const listener = (error: unknown) => {
    const stack = error instanceof Error ? (error.stack ?? "") : "";
    if (stack.includes(input.extensionPath)) input.log.error("uncaught", error);
  };
  source.on("uncaughtExceptionMonitor", listener);
  source.on("unhandledRejection", listener);
  return () => {
    source.off("uncaughtExceptionMonitor", listener);
    source.off("unhandledRejection", listener);
  };
}
