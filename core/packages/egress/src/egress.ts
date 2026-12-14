import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { isIP } from "node:net";
import { dirname } from "node:path";
import { rootCertificates } from "node:tls";
import { Agent, EnvHttpProxyAgent, fetch as undiciFetch, WebSocket, type Dispatcher } from "undici";

/**
 * Why a request leaves the machine. Logged with every request, so the Privacy page can show
 * what went where (R24.2).
 */
export type EgressPurpose = `model:${string}` | `messaging:${"slack" | "discord" | "telegram"}` | "catalog" | "registry" | "web" | `mcp:${string}` | `sandbox:${string}` | "update" | "companion" | "test" | "billing" | "telemetry" | "crew";

export interface EgressOptions {
  /** `data/audit/egress.jsonl`. */
  readonly auditLog: string;
  /** Proxy settings; each falls back to HTTPS_PROXY / HTTP_PROXY / NO_PROXY (upper or lower case). */
  readonly proxy?: { readonly httpsProxy?: string; readonly httpProxy?: string; readonly noProxy?: string };
  /** Extra PEM files trusted on top of the system roots, for TLS-inspecting corporate proxies. */
  readonly caFiles?: readonly string[];
  /** Local-only mode (R24.3): only loopback hosts and `allowHosts` are reachable. */
  readonly localOnly?: boolean;
  /** Hosts allowed in local-only mode, for example a LAN Ollama box (`gpu.lan` or `10.0.0.5`). */
  readonly allowHosts?: readonly string[];
  readonly clock?: () => number;
  /** Test hook: use this dispatcher instead of the proxy-aware one. */
  readonly dispatcher?: Dispatcher;
}

type ReferrerPolicy = NonNullable<RequestInit["referrerPolicy"]>;

export interface EgressRequest extends Omit<RequestInit, "dispatcher" | "body"> {
  readonly purpose: EgressPurpose;
  readonly sessionId?: string;
  /** Strings and bytes only, so the request size is known for the audit log. */
  readonly body?: string | Uint8Array;
}

/** One line of `egress.jsonl`. Never holds request or response bodies, headers, or query strings. */
export interface EgressRecord {
  readonly at: string;
  readonly host: string;
  readonly method: string;
  readonly purpose: EgressPurpose;
  readonly sessionId: string | null;
  readonly status: number | null;
  readonly bytesOut: number;
  readonly bytesIn: number;
  readonly durationMs: number;
  readonly outcome: "ok" | "blocked" | "error" | "aborted";
  readonly error?: string;
}

export class EgressBlockedError extends Error {
  override readonly name = "EgressBlockedError";
  readonly host: string;
  constructor(host: string) {
    super(`${host} is blocked in local-only mode. Add it to the local-only allowlist to reach it.`);
    this.host = host;
  }
}

/** Loopback in any spelling: localhost names, 127.0.0.0/8, ::1, and IPv4-mapped ::ffff:127.x. */
export function isLoopback(host: string): boolean {
  const bare = host.replace(/^\[|\]$/g, "").toLowerCase();
  if (bare === "localhost" || bare.endsWith(".localhost")) return true;
  if (isIP(bare) === 4) return bare.startsWith("127.");
  if (isIP(bare) === 6) return bare === "::1" || /^::ffff:127\./.test(bare) || /^0*:0*:0*:0*:0*:0*:0*:0*1$/.test(bare);
  return false;
}

const environment = (name: string): string | undefined => process.env[name] ?? process.env[name.toLowerCase()] ?? undefined;

/**
 * The only way the Core reaches the network (design: "Egress service"). Every request goes
 * through one proxy-aware undici dispatcher, is checked against local-only mode, and is
 * recorded in the audit log without its body.
 */
export class Egress {
  readonly #options: EgressOptions;
  readonly #dispatcher: Dispatcher;
  #directLoopback: Dispatcher | undefined;
  readonly #clock: () => number;
  #localOnly: boolean;
  #allowHosts: readonly string[];
  #allow: ReadonlySet<string>;
  /** Requests and tunnels in flight, so turning local-only on can cut the ones it now blocks. */
  readonly #open = new Set<{ readonly host: string; readonly cut: () => void }>();
  readonly #sockets = new Set<() => void>();

  constructor(options: EgressOptions) {
    this.#options = options;
    this.#clock = options.clock ?? Date.now;
    this.#localOnly = options.localOnly === true;
    this.#allowHosts = normalizeHosts(options.allowHosts ?? []);
    this.#allow = new Set(this.#allowHosts);
    this.#dispatcher = options.dispatcher ?? Egress.createDispatcher(options);
    mkdirSync(dirname(options.auditLog), { recursive: true, mode: 0o700 });
  }

  /** `data/audit/egress.jsonl`, for the Privacy page's reader. */
  get auditLog(): string {
    return this.#options.auditLog;
  }

  static createDispatcher(options: Pick<EgressOptions, "proxy" | "caFiles">): Dispatcher {
    const extra = (options.caFiles ?? []).map((file) => readFileSync(file, "utf8"));
    const tls = extra.length > 0 ? { ca: [...rootCertificates, ...extra] } : undefined;
    const httpsProxy = options.proxy?.httpsProxy ?? environment("HTTPS_PROXY");
    const httpProxy = options.proxy?.httpProxy ?? environment("HTTP_PROXY");
    const noProxy = options.proxy?.noProxy ?? environment("NO_PROXY");
    return new EnvHttpProxyAgent({
      ...(httpsProxy ? { httpsProxy } : {}),
      ...(httpProxy ? { httpProxy } : {}),
      ...(noProxy ? { noProxy } : {}),
      ...(tls ? { connect: tls, requestTls: tls, proxyTls: tls } : {}),
    });
  }

  get localOnly(): boolean {
    return this.#localOnly;
  }

  /** The local-only allowlist, lowercased and without brackets. */
  get allowHosts(): readonly string[] {
    return this.#allowHosts;
  }

  /**
   * Change local-only mode while the Core runs (the Privacy page and the `mermaide.network.*`
   * settings). Every request checks the mode when it starts, so the next one follows it; turning
   * it on also cuts the requests and sandbox tunnels already open to hosts it now blocks.
   * Returns how many were cut.
   */
  setNetworkMode(mode: { readonly localOnly: boolean; readonly allowHosts: readonly string[] }): { readonly cut: number } {
    this.#localOnly = mode.localOnly;
    this.#allowHosts = normalizeHosts(mode.allowHosts);
    this.#allow = new Set(this.#allowHosts);
    let cut = 0;
    for (const entry of [...this.#open]) {
      if (this.allows(entry.host)) continue;
      this.#open.delete(entry);
      cut += 1;
      entry.cut();
    }
    return { cut };
  }

  /**
   * Track a connection to `host` made on the Core's behalf (the sandbox proxy's tunnels), so a
   * change to local-only mode can cut it. Returns the function that stops tracking it.
   */
  watch(host: string, cut: () => void): () => void {
    const entry = { host, cut };
    this.#open.add(entry);
    return () => this.#open.delete(entry);
  }

  /** Whether local-only mode lets this host through. */
  allows(host: string): boolean {
    if (!this.#localOnly) return true;
    const bare = host.replace(/^\[|\]$/g, "").toLowerCase();
    return isLoopback(bare) || this.#allow.has(bare);
  }

  async fetch(input: string | URL, request: EgressRequest): Promise<Response> {
    return this.#fetch(input, request, this.#dispatcher);
  }

  /** Audits connection metadata only. Uses the same proxy/CA dispatcher; redirects are refused by undici. */
  webSocket(input: string | URL, options: { purpose: EgressPurpose; signal: AbortSignal }): WebSocket {
    const url = new URL(input), started = this.#clock();
    if (!["ws:", "wss:"].includes(url.protocol) || url.username || url.password || url.hash) throw new Error("Invalid WebSocket destination.");
    const base = { host: url.host, method: "GET", purpose: options.purpose, sessionId: null, bytesOut: 0, bytesIn: 0 };
    if (!this.allows(url.hostname)) { this.#record({ ...base, status: null, durationMs: 0, outcome: "blocked" }); throw new EgressBlockedError(url.hostname); }
    options.signal.throwIfAborted();
    let abort: (() => void) | undefined, socket: import("node:stream").Duplex | undefined;
    let cut = false, failed = false, opened = false;
    const cancel = () => { abort?.(); socket?.destroy(); };
    const unwatch = this.watch(url.hostname, () => { cut = true; cancel(); });
    // Capture the public Dispatcher cancellation/upgrade handles, including during handshake.
    const dispatcher = this.#dispatcher.compose(dispatch => (request, handler) => dispatch(request, new Proxy(handler, { get(target, key) {
      if (key === "onRequestStart") return (controller: Dispatcher.DispatchController, context: unknown) => { abort = () => controller.abort(new Error("WebSocket connection cancelled.")); target.onRequestStart?.(controller, context); if (cut || options.signal.aborted) controller.abort(new Error("WebSocket connection cancelled.")); };
      if (key === "onRequestUpgrade") return (controller: Dispatcher.DispatchController, status: number, headers: import("node:http").IncomingHttpHeaders, stream: import("node:stream").Duplex) => { socket = stream; target.onRequestUpgrade?.(controller, status, headers, stream); if (cut || options.signal.aborted) stream.destroy(); };
      const value: unknown = Reflect.get(target, key); return typeof value === "function" ? value.bind(target) : value;
    } })));
    let ws: WebSocket;
    try { ws = new WebSocket(url, { dispatcher }); } catch { unwatch(); throw new Error("WebSocket setup failed."); }
    this.#sockets.add(cancel); options.signal.addEventListener("abort", cancel, { once: true });
    ws.addEventListener("open", () => { opened = true; this.#record({ ...base, status: 101, durationMs: this.#clock() - started, outcome: "ok" }); }, { once: true });
    ws.addEventListener("error", () => { failed = true; }, { once: true });
    ws.addEventListener("close", () => {
      unwatch(); this.#sockets.delete(cancel); options.signal.removeEventListener("abort", cancel);
      this.#record({ ...base, status: opened ? 101 : null, durationMs: this.#clock() - started, outcome: cut ? "blocked" : options.signal.aborted ? "aborted" : failed ? "error" : "ok" });
    }, { once: true });
    return ws;
  }

  /** Host-only local calibration: literal loopback, no proxy, no redirect, normal audit/policy. */
  async fetchLoopback(input: string | URL, request: EgressRequest): Promise<Response> {
    const url = new URL(input);
    if (!["http:", "https:"].includes(url.protocol) || !["127.0.0.1", "[::1]"].includes(url.hostname) || url.username || url.password) {
      this.#record({ host: url.host, method: (request.method ?? "GET").toUpperCase(), purpose: request.purpose, sessionId: request.sessionId ?? null, bytesOut: 0, bytesIn: 0, status: null, durationMs: 0, outcome: "blocked", error: "Direct-loopback scope refused" });
      throw new EgressBlockedError(url.hostname);
    }
    if (!this.#directLoopback) {
      const extra = (this.#options.caFiles ?? []).map(file => readFileSync(file, "utf8"));
      this.#directLoopback = new Agent(extra.length ? { connect: { ca: [...rootCertificates, ...extra] } } : {});
    }
    return this.#fetch(url, { ...request, redirect: "error" }, this.#directLoopback);
  }

  async #fetch(input: string | URL, request: EgressRequest, dispatcher: Dispatcher): Promise<Response> {
    let url = new URL(input);
    const { purpose, sessionId, body: initialBody, ...init } = request;
    let body = initialBody;
    let method = (init.method ?? "GET").toUpperCase();
    const headers = new Headers(init.headers);
    const redirect = init.redirect ?? "follow";
    let referrer = init.referrer;
    let referrerPolicy: ReferrerPolicy = init.referrerPolicy || "strict-origin-when-cross-origin";

    for (let hops = 0; ; hops++) {
      const current = url;
      const started = this.#clock();
      const bytesOut = body === undefined ? 0 : typeof body === "string" ? Buffer.byteLength(body) : body.byteLength;
      const base = { host: current.host, method, purpose, sessionId: sessionId ?? null, bytesOut };
      if (!this.allows(current.hostname)) {
        this.#record({ ...base, status: null, bytesIn: 0, durationMs: 0, outcome: "blocked" });
        throw new EgressBlockedError(current.hostname);
      }
      if (current.protocol !== "https:" && current.protocol !== "http:") throw new TypeError("Egress only speaks http and https");

      // Watch the actual hop, including its streaming response.
      const cutter = new AbortController();
      let cut = false;
      const unwatch = this.watch(current.hostname, () => {
        cut = true;
        cutter.abort(new EgressBlockedError(current.hostname));
      });
      const signal = init.signal ? AbortSignal.any([init.signal, cutter.signal]) : cutter.signal;
      let response: Response | undefined;
      try {
        // Keep only the referrer information this hop may send. A later policy cannot restore it.
        referrer = redirectReferrer(referrer, referrerPolicy, current);
        const answer = await undiciFetch(current, {
          ...(init as Parameters<typeof undiciFetch>[1]), method, headers: [...headers], signal, redirect: "manual", referrerPolicy, ...(referrer === undefined ? {} : { referrer }),
          ...(body === undefined ? {} : { body }), dispatcher,
        });
        response = answer as unknown as Response;
        const status = response.status;
        const location = response.headers.get("location");
        if ([301, 302, 303, 307, 308].includes(status)) {
          if (redirect === "error") throw new TypeError("Redirects are disabled");
          if (redirect === "follow" && location !== null) {
            if (hops >= 20) throw new TypeError("Too many redirects");
            let next: URL;
            try { next = new URL(location, current); } catch { throw new TypeError("Invalid redirect destination"); }
            if (!["http:", "https:"].includes(next.protocol) || next.username || next.password) throw new TypeError("Unsupported redirect destination");
            if (init.mode === "same-origin" && next.origin !== current.origin) throw new TypeError("Cross-origin redirect in same-origin mode");
            // Release the intermediate response without buffering arbitrary redirect bodies.
            await response.body?.cancel();
            if (cut) throw new EgressBlockedError(current.hostname);
            this.#record({ ...base, status, bytesIn: 0, durationMs: this.#clock() - started, outcome: "ok" });
            unwatch();
            if ((status === 301 || status === 302) && method === "POST" || status === 303 && method !== "GET" && method !== "HEAD") {
              method = "GET";
              body = undefined;
              for (const name of ["content-encoding", "content-language", "content-location", "content-type", "content-length"]) headers.delete(name);
            }
            if (next.origin !== current.origin) {
              for (const name of ["authorization", "proxy-authorization", "cookie", "host"]) headers.delete(name);
            }
            const policies: ReferrerPolicy[] = ["no-referrer", "no-referrer-when-downgrade", "origin", "origin-when-cross-origin", "same-origin", "strict-origin", "strict-origin-when-cross-origin", "unsafe-url"];
            for (const token of response.headers.get("referrer-policy")?.split(",") ?? []) {
              if (policies.includes(token.trim() as ReferrerPolicy)) referrerPolicy = token.trim() as ReferrerPolicy;
            }
            url = next;
            continue;
          }
        }
        return this.#countBody(response, (bytesIn, outcome, error) => {
          unwatch();
          this.#record({ ...base, status, bytesIn, durationMs: this.#clock() - started, outcome: cut ? "blocked" : outcome, ...(error ? { error } : {}) });
        });
      } catch (error) {
        await response?.body?.cancel().catch(() => {});
        unwatch();
        const aborted = init.signal?.aborted === true;
        this.#record({ ...base, status: response?.status ?? null, bytesIn: 0, durationMs: this.#clock() - started, outcome: cut ? "blocked" : aborted ? "aborted" : "error", error: describe(error) });
        if (cut) throw new EgressBlockedError(current.hostname);
        throw error;
      }
    }
  }

  /** Wrap the body so its size is logged once it has been read, cancelled, or failed. */
  #countBody(response: Response, done: (bytesIn: number, outcome: EgressRecord["outcome"], error?: string) => void): Response {
    if (!response.body) {
      done(0, "ok");
      return response;
    }
    let bytes = 0;
    let finished = false;
    const finish = (outcome: EgressRecord["outcome"], error?: string) => {
      if (finished) return;
      finished = true;
      done(bytes, outcome, error);
    };
    const reader = response.body.getReader();
    const counted = new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          const { value, done: end } = await reader.read();
          if (end) {
            finish("ok");
            controller.close();
            return;
          }
          bytes += value.byteLength;
          controller.enqueue(value);
        } catch (error) {
          finish("error", describe(error));
          controller.error(error);
        }
      },
      async cancel(reason) {
        finish("aborted");
        await reader.cancel(reason);
      },
    });
    return new Response(counted, { status: response.status, statusText: response.statusText, headers: response.headers });
  }

  /** Record a request made on the Core's behalf elsewhere (the sandbox's egress proxy). */
  audit(entry: Omit<EgressRecord, "at">): void {
    this.#record(entry);
  }
  #record(entry: Omit<EgressRecord, "at">): void {
    const record: EgressRecord = { at: new Date(this.#clock()).toISOString(), ...entry };
    try {
      appendFileSync(this.#options.auditLog, `${JSON.stringify(record)}\n`, { mode: 0o600 });
    } catch {
      // The audit log must never break a request (for example on a full disk).
    }
  }

  async close(): Promise<void> {
    for (const cancel of this.#sockets) cancel();
    await this.#directLoopback?.close();
    await this.#dispatcher.close();
  }
}

/** Lowercased, trimmed, brackets dropped, empty entries and duplicates removed, order kept. */
function normalizeHosts(hosts: readonly string[]): readonly string[] {
  return [...new Set(hosts.map((host) => host.trim().replace(/^\[|\]$/g, "").toLowerCase()).filter(Boolean))];
}

/** Progressively reduce explicit referrers under the Fetch referrer-policy rules. */
function redirectReferrer(referrer: string | undefined, policy: ReferrerPolicy, destination: URL): string | undefined {
  if (referrer === undefined || referrer === "" || referrer === "about:client") return referrer;
  const source = new URL(referrer);
  if (!["http:", "https:"].includes(source.protocol)) return "";
  source.username = "";
  source.password = "";
  source.hash = "";
  const origin = source.origin + "/";
  const full = source.href.length > 4096 ? origin : source.href;
  const sameOrigin = source.origin === destination.origin;
  const trustworthy = (url: URL) => url.protocol === "https:" || isLoopback(url.hostname);
  const downgrade = trustworthy(source) && !trustworthy(destination);
  switch (policy) {
    case "no-referrer": return "";
    case "same-origin": return sameOrigin ? full : "";
    case "origin": return origin;
    case "strict-origin": return downgrade ? "" : origin;
    case "origin-when-cross-origin": return sameOrigin ? full : origin;
    case "strict-origin-when-cross-origin": return sameOrigin ? full : downgrade ? "" : origin;
    case "no-referrer-when-downgrade": return downgrade ? "" : full;
    case "unsafe-url": return full;
    default: return "";
  }
}

function describe(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  const cause = error.cause instanceof Error ? `: ${"code" in error.cause ? String(error.cause.code) : error.cause.message}` : "";
  return `${error.name}: ${error.message}${cause}`.slice(0, 300);
}
