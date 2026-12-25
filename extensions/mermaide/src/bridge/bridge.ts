import type { ClientError, CoreState, EventEnvelope, Result, RouteId, WebviewCallError } from "@mermaide/protocol";
import { WebviewRelay, type RelayHandlers } from "./relay.ts";
import { CoreEventStream } from "./sse.ts";
import { CoreSupervisor, HANDSHAKE_TIMEOUT_MS, type CoreLaunch, type RunningCore } from "./supervisor.ts";

const STREAM_RETRY_MS = 1_000;

/**
 * Everything between the IDE and the Core, without VS Code APIs: the supervised Core process,
 * one event stream that follows it across restarts, and the relay to webviews.
 */
export class CoreBridge {
  readonly relay: WebviewRelay;
  readonly #supervisor: CoreSupervisor;
  readonly #listeners = new Set<(state: CoreState) => void>();
  readonly #eventListeners = new Set<(event: EventEnvelope) => void>();
  readonly #resetListeners = new Set<() => void>();
  #stream: CoreEventStream | undefined;
  #lastEventId: string | undefined;
  #disposed = false;
  #maintenance = false;
  #afterMaintenance = false;

  constructor(options: {
    readonly launch: CoreLaunch;
    readonly onLog: (line: string) => void;
    readonly restartDelay?: (attempt: number) => number;
    /** VS Code-side handlers for webview requests (saving files, running commands). */
    readonly save?: RelayHandlers["save"];
    readonly command?: RelayHandlers["command"];
    readonly network?: RelayHandlers["network"];
  }) {
    this.relay = new WebviewRelay({
      onRejected: (detail) => options.onLog(`[relay] rejected a webview message: ${detail}`),
      call: (route, request) => this.call(route, request),
      ...(options.save ? { save: options.save } : {}),
      ...(options.command ? { command: options.command } : {}),
      ...(options.network ? { network: options.network } : {}),
    });
    this.#supervisor = new CoreSupervisor({
      launch: options.launch,
      onLog: options.onLog,
      ...(options.restartDelay ? { restartDelay: options.restartDelay } : {}),
      onState: (state) => {
        this.relay.setState(state);
        for (const listener of this.#listeners) listener(state);
      },
      onReady: (core) => {
        if (this.#afterMaintenance) { this.#afterMaintenance = false; this.relay.reset(); for (const listener of this.#resetListeners) listener(); }
        void this.#follow(core, options.onLog);
      },
    });
  }

  get state(): CoreState {
    return this.#supervisor.state;
  }

  /** The running Core's client, when it's healthy. */
  get core(): RunningCore | undefined {
    return this.#supervisor.core;
  }

  get pid(): number | undefined {
    return this.#supervisor.pid;
  }

  onState(listener: (state: CoreState) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  /** Every Core event, for host-side views such as the usage status bar item. */
  onEvent(listener: (event: EventEnvelope) => void): () => void {
    this.#eventListeners.add(listener);
    return () => this.#eventListeners.delete(listener);
  }

  /**
   * Call a Core route by id with an untyped request (from a webview). The Core validates the
   * request with the route's schemas, so a malformed one comes back as a 400.
   */
  /** Events were missed (a replay gap or another Core): host-side stores refetch their snapshots. */
  onReset(listener: () => void): () => void {
    this.#resetListeners.add(listener);
    return () => this.#resetListeners.delete(listener);
  }
  async call(route: RouteId, request: unknown): Promise<{ readonly ok: true; readonly value: unknown } | { readonly ok: false; readonly error: WebviewCallError }> {
    const core = this.#supervisor.core;
    if (!core) return { ok: false, error: { status: 503, code: "unavailable", message: "The Agent Core isn't running." } };
    // The typed client narrows requests per route; this entry point takes any route by id.
    const call = core.client.call as (id: RouteId, request: unknown) => Promise<Result<unknown, ClientError>>;
    const result = await call(route, request);
    return result.ok ? { ok: true, value: result.value } : { ok: false, error: { status: result.error.status, code: result.error.code, message: result.error.message } };
  }

  start(): void {
    this.#supervisor.start();
  }

  restart(): Promise<void> {
    if (this.#maintenance) return Promise.reject(new Error("Data maintenance is in progress"));
    return this.#supervisor.restart();
  }

  async maintenance<T>(run: () => Promise<T>): Promise<T> {
    if (this.#maintenance || this.#disposed) throw new Error("Data maintenance is already running or the host is closed");
    this.#maintenance = true; let fenced = false;
    try {
      // A recovery notification can be accepted just as our previous maintenance
      // operation starts a new client-owned Core. Wait for that exact restart's
      // existing handshake deadline before requesting a new maintenance fence.
      if (this.#afterMaintenance && !this.#supervisor.core) await this.#waitForMaintenanceRestart();
      if (this.#supervisor.core?.daemon) throw new Error("Stop the workspace daemon before offline data maintenance.");
      const result = await this.call("putDataMaintenance", { body: { active: true } });
      if (!result.ok) throw new Error(result.error.message); fenced = true;
      this.#stream?.close(); await this.#supervisor.stop();
      return await run();
    } finally {
      if (fenced && !this.#disposed) {
        if (this.#supervisor.core) await this.call("putDataMaintenance", { body: { active: false } });
        else { this.#lastEventId = undefined; this.#afterMaintenance = true; this.#supervisor.start(); }
      }
      this.#maintenance = false;
    }
  }

  #waitForMaintenanceRestart(): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const finish = (error?: Error) => {
        clearTimeout(timer); unsubscribe();
        if (error) reject(error); else resolve();
      };
      const inspect = (state: CoreState) => {
        if (state.kind === "healthy" && this.#supervisor.core) finish();
        else if (state.kind !== "starting" || this.#disposed) finish(new Error("The Agent Core did not restart after data maintenance."));
      };
      const unsubscribe = this.onState(inspect);
      const timer = setTimeout(() => finish(new Error("The Agent Core did not complete its maintenance restart handshake.")), HANDSHAKE_TIMEOUT_MS);
      inspect(this.state);
    });
  }

  async dispose(): Promise<void> {
    this.#disposed = true;
    this.#stream?.close();
    await this.#supervisor.stop();
  }

  /** Keep one event stream open to this Core until it's replaced or stops. */
  async #follow(core: RunningCore, onLog: (line: string) => void): Promise<void> {
    this.#stream?.close();
    while (!this.#disposed && this.#supervisor.core === core) {
      const stream = new CoreEventStream({
        baseUrl: core.baseUrl,
        token: core.token,
        onItem: (item) => {
          if (item.kind === "event") {
            this.relay.publish(item.event);
            for (const listener of this.#eventListeners) listener(item.event);
          } else if (item.kind === "reset") {
            this.relay.reset();
            for (const listener of this.#resetListeners) listener();
          }
        },
        onMalformed: (detail) => onLog(`[events] malformed event: ${detail}`),
      });
      if (this.#lastEventId) stream.resumeFrom(this.#lastEventId);
      this.#stream = stream;
      try {
        await stream.runOnce();
      } catch (error) {
        if (this.#supervisor.core === core) onLog(`[events] stream dropped: ${error instanceof Error ? error.message : String(error)}`);
      }
      this.#lastEventId = stream.lastEventId ?? this.#lastEventId;
      if (this.#supervisor.core === core && !this.#disposed) await new Promise((resolve) => setTimeout(resolve, STREAM_RETRY_MS));
    }
  }
}
