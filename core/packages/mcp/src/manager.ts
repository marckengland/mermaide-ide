// The MCP manager (R6.1–R6.4, R6.7; design: "MCP"). It keeps one client per configured server,
// from the config compiler's merged server list, and reconnects a server when its entry changes
// (the config watcher recompiles on save), all without restarting the Core.
//
// - stdio servers: `$env:` references resolve right before the process starts (the keychain, then
//   the Core's environment; each value is told to the redactor). With `sandbox: true` the process
//   runs in the OS sandbox with the policy's profile, reaching only `sandboxAllowHosts` through
//   the egress proxy. The sandbox's resources are released when the process exits.
// - Streamable HTTP servers: every request goes through Egress (`mcp:<server>` in the audit log);
//   `$env:` references in `headers` resolve at each connect. OAuth tokens live in the keychain.
// - Status per server: disabled, connecting, connected, failed (with the error), or needs_auth
//   (with the URL to sign in at). Enable, disable, and reconnect act at once.
// - Tools: each connected server's tools, as `mcp:<server>.<tool>` engine tools (a `ToolSource`).
//   `autoApprove` lists become allow rules through `permissionLayers()`.
import type { McpServer } from "@mermaide/config";
import type { Egress } from "@mermaide/egress";
import type { LayerInput, SecretReferences } from "@mermaide/policy";
import { spawnTarget, type Sandbox, type SandboxProfile } from "@mermaide/sandbox";
import type { Tool, ToolSource } from "@mermaide/engine";
import { UnauthorizedError } from "@modelcontextprotocol/sdk/client/auth.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { ToolListChangedNotificationSchema } from "@modelcontextprotocol/sdk/types.js";
import { parseServers, type ServerProblem, type ServerSpec } from "./config.ts";
import { egressFetch } from "./fetch.ts";
import { KeychainOAuthProvider, type SecretStore } from "./oauth.ts";
import { schemaTokens } from "./meter.ts";
import { autoApproveLayers, DEFAULT_MCP_TOOL_TIMEOUT_MS, mcpTool, type ListedTool } from "./tools.ts";

export type ServerState =
  | { readonly kind: "disabled" }
  | { readonly kind: "connecting" }
  | { readonly kind: "connected"; readonly since: string }
  | { readonly kind: "failed"; readonly error: string; readonly at: string }
  /** A remote server wants the user to sign in; the redirect's code goes to `finishAuth`. */
  | { readonly kind: "needs_auth"; readonly authorizationUrl: string };

export interface ServerStatus {
  readonly name: string;
  readonly scope: ServerSpec["scope"];
  readonly source: ServerSpec["source"];
  readonly overridden: ServerSpec["overridden"];
  readonly transport: "stdio" | "http";
  readonly sandboxed: boolean;
  readonly autoApprove: readonly string[];
  /** Set by `enable` or `disable` in this Core run; null when the file's `disabled` decides. */
  readonly enabledOverride: boolean | null;
  readonly state: ServerState;
  readonly tools: readonly { readonly name: string; readonly description: string | null }[];
  /** Tokens the tool schemas add to each model call (approx.; counted when the tools are listed). 0 unless connected. */
  readonly schemaTokens: number;
}

export type ManagerError = { readonly kind: "not_found"; readonly message: string } | { readonly kind: "invalid_input"; readonly message: string } | { readonly kind: "failed"; readonly message: string };
export type ManagerResult = { readonly ok: true; readonly value: ServerStatus } | { readonly ok: false; readonly error: ManagerError };
export type SignInResult = { readonly ok: true; readonly value: { readonly status: ServerStatus; readonly authorizationUrl: string | null } } | { readonly ok: false; readonly error: ManagerError };

const UNKNOWN_SIGN_IN: ManagerError = { kind: "invalid_input", message: "This sign-in link isn't valid: it was already used, it expired, or Mermaide didn't start it. Start the sign-in again from Mermaide." };
/** An OAuth error code as RFC 6749 spells them; anything else is shown as "an error". */
const OAUTH_ERROR = /^[A-Za-z0-9_.-]{1,64}$/;

export interface McpManagerOptions {
  /** The folder stdio servers start in. */
  readonly workspace: string;
  readonly egress: Pick<Egress, "fetch">;
  /** Where OAuth tokens and client registrations are kept. */
  readonly keychain: SecretStore;
  /** Resolves `$env:` references (the keychain, then the environment), telling the redactor each value. */
  readonly secrets: Pick<SecretReferences, "prepare">;
  readonly sandbox: Pick<Sandbox, "wrap">;
  /** The sandbox profile for a sandboxed stdio server: the policy's floors, with these hosts reachable. */
  readonly profile: (allowHosts: readonly string[]) => SandboxProfile;
  /** The environment stdio servers start from (the Core's, filtered like the shell's). */
  readonly baseEnv: Readonly<Record<string, string | undefined>>;
  /** The OAuth redirect: the Core's callback route. */
  readonly redirectUrl?: () => string | undefined;
  /** Cleans text from a server (its stderr in an error) before it's shown or logged. */
  readonly redact?: (text: string) => string;
  readonly clientInfo?: { readonly name: string; readonly version: string };
  readonly connectTimeoutMs?: number;
  readonly toolTimeoutMs?: number;
  readonly log?: (message: string, data: Readonly<Record<string, unknown>>) => void;
  readonly clock?: () => number;
  /** Exact-source and registry safety admission, checked before every transport launch. */
  readonly admit?: (spec: ServerSpec) => Promise<void>;
  /** Fresh host authority after asynchronous preparation, immediately before transport startup. */
  readonly stillAdmitted?: (spec: ServerSpec) => boolean;
}

interface Live {
  readonly client: Client;
  tools: readonly ListedTool[];
  /** `schemaTokens` of `tools`, counted when they're listed. */
  schemaTokens: number;
  close(): Promise<void>;
}

interface Entry {
  spec: ServerSpec;
  override: boolean | null;
  state: ServerState;
  /** Bumped by every start and stop: a connect that finishes after a newer one began is dropped. */
  generation: number;
  live: Live | undefined;
  /** A remote server's sign-in: kept while it waits for the user, so `finishAuth` finishes the same flow. */
  auth: { readonly provider: KeychainOAuthProvider; readonly transport: StreamableHTTPClientTransport; authorizationUrl: string | undefined } | undefined;
  /** The last few KB of a stdio server's stderr, for the error when it fails. */
  stderr: string;
}

const STDERR_KEPT = 2000;
const describe = (error: unknown): string => (error instanceof Error ? error.message : String(error));

export class McpManager implements ToolSource {
  readonly #options: McpManagerOptions;
  readonly #entries = new Map<string, Entry>();
  readonly #listeners = new Set<() => void>();
  #problems: readonly ServerProblem[] = [];
  #tools: readonly Tool[] = [];
  #layers: readonly LayerInput[] = [];
  #tail: Promise<unknown> = Promise.resolve();
  #closed = false;

  constructor(options: McpManagerOptions) {
    this.#options = options;
  }

  /** The servers' current tools. The same array until a server connects, goes away, or changes its tools. */
  tools(): readonly Tool[] {
    return this.#tools;
  }

  /** `autoApprove` lists of the enabled servers, as permission layers to add to the config's. */
  permissionLayers(): readonly LayerInput[] {
    return this.#layers;
  }

  /** Entries the manager couldn't use (a bad name or shape), from the last `apply`. */
  get problems(): readonly ServerProblem[] {
    return this.#problems;
  }

  /** Called whenever a status, the tool list, or the permission layers change. */
  onChange(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  status(): ServerStatus[] {
    return [...this.#entries.values()].map((entry) => this.#status(entry)).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  }

  get(name: string): ServerStatus | undefined {
    const entry = this.#entries.get(name);
    return entry ? this.#status(entry) : undefined;
  }

  /**
   * Take the config compiler's merged servers: new ones start, removed ones stop, ones whose
   * command, URL, or settings for reaching them changed reconnect, and the rest keep their
   * connection. Resolves once every connect it started has finished or failed.
   */
  async apply(servers: readonly McpServer[], options: { readonly retryFailed?: boolean } = {}): Promise<void> {
    // The bookkeeping runs one apply at a time; the connects it starts are awaited outside, so
    // enable, disable, and the next apply don't wait on a slow server (generations drop stale ones).
    const pending = await this.#serial(async () => {
      if (this.#closed) return [];
      const { specs, problems } = parseServers(servers);
      this.#problems = problems;
      for (const problem of problems) this.#options.log?.("an MCP server entry can't be used", { server: problem.name, file: problem.source.path, message: problem.message });
      const wanted = new Map(specs.map((spec) => [spec.name, spec]));
      const pending: Promise<void>[] = [];
      for (const [name, entry] of this.#entries) {
        if (wanted.has(name)) continue;
        this.#entries.delete(name);
        pending.push(this.#stop(entry));
      }
      for (const spec of specs) {
        const entry = this.#entries.get(spec.name);
        if (!entry) {
          const added: Entry = { spec, override: null, state: { kind: "disabled" }, generation: 0, live: undefined, auth: undefined, stderr: "" };
          this.#entries.set(spec.name, added);
          if (this.#enabled(added)) pending.push(this.#start(added));
          continue;
        }
        const reconnect = entry.spec.fingerprint !== spec.fingerprint;
        const wasEnabled = this.#enabled(entry);
        entry.spec = spec;
        if (reconnect) entry.auth = undefined;
        const enabled = this.#enabled(entry);
        if (!enabled && wasEnabled) pending.push(this.#stop(entry));
        else if (enabled && (reconnect || !wasEnabled || options.retryFailed === true && entry.state.kind === "failed")) pending.push(this.#start(entry));
      }
      this.#changed();
      return pending;
    });
    await Promise.all(pending);
  }

  enable(name: string): Promise<ManagerResult> {
    return this.#act(name, async (entry) => {
      entry.override = true;
      if (entry.live === undefined && entry.state.kind !== "connecting") await this.#start(entry);
      else this.#changed();
    });
  }

  disable(name: string): Promise<ManagerResult> {
    return this.#act(name, async (entry) => {
      entry.override = false;
      await this.#stop(entry);
    });
  }

  /** Close the server's connection (a stdio server's process too) and connect again. */
  reconnect(name: string): Promise<ManagerResult> {
    return this.#act(name, async (entry) => {
      if (!this.#enabled(entry)) throw new ManagerRequestError({ kind: "invalid_input", message: `The ${name} MCP server is disabled; enable it to connect.` });
      entry.auth = undefined;
      await this.#start(entry);
    });
  }

  /**
   * Finish a remote server's sign-in with the code the authorization server sent back (and its
   * `state`, which must match the one sent). The tokens go to the keychain, then it connects.
   */
  finishAuth(input: { readonly name: string; readonly code: string; readonly state?: string }): Promise<ManagerResult> {
    return this.#act(input.name, async (entry) => {
      const auth = entry.auth;
      if (entry.state.kind !== "needs_auth" || !auth) throw new ManagerRequestError({ kind: "invalid_input", message: `The ${input.name} MCP server isn't waiting for a sign-in.` });
      if (input.state !== undefined && !auth.provider.takeState(input.state)) throw new ManagerRequestError({ kind: "invalid_input", message: "The sign-in's state doesn't match the one Mermaide sent; start the sign-in again." });
      try {
        await auth.transport.finishAuth(input.code);
      } catch (error) {
        throw new ManagerRequestError({ kind: "failed", message: `Signing in to ${input.name} failed: ${describe(error)}` });
      }
      await this.#start(entry);
    });
  }

  /**
   * Start a remote server's sign-in: the authorization URL for the user to open, or null when it
   * connected without one (its tokens were still good). A sign-in whose state was used or has
   * expired starts over with a new one.
   */
  async signIn(name: string): Promise<SignInResult> {
    let authorizationUrl: string | null = null;
    const pending = (entry: Entry): string | undefined => (entry.state.kind === "needs_auth" && entry.auth?.provider.pendingState !== undefined ? entry.state.authorizationUrl : undefined);
    const result = await this.#act(name, async (entry) => {
      if (entry.spec.transport.kind !== "http") throw new ManagerRequestError({ kind: "invalid_input", message: `The ${name} MCP server runs locally over stdio; it doesn't sign in.` });
      if (!this.#enabled(entry)) throw new ManagerRequestError({ kind: "invalid_input", message: `The ${name} MCP server is disabled; enable it to sign in.` });
      if (entry.state.kind !== "connected" && pending(entry) === undefined) await this.#start(entry);
      authorizationUrl = pending(entry) ?? null;
      if (authorizationUrl === null && entry.state.kind === "failed") throw new ManagerRequestError({ kind: "failed", message: entry.state.error });
    });
    return result.ok ? { ok: true, value: { status: result.value, authorizationUrl } } : result;
  }

  /**
   * Finish the sign-in whose OAuth `state` this is: the authorization server's redirect to the
   * Core's callback. The state is used up first, so the same redirect can't finish twice.
   */
  async completeSignIn(input: { readonly state: string; readonly code: string }): Promise<ManagerResult> {
    const entry = this.#takeSignIn(input.state);
    if (!entry) return { ok: false, error: UNKNOWN_SIGN_IN };
    return this.#act(entry.spec.name, async (current) => {
      const auth = current.auth;
      if (current !== entry || !auth) throw new ManagerRequestError(UNKNOWN_SIGN_IN);
      try {
        await auth.transport.finishAuth(input.code);
      } catch (error) {
        throw new ManagerRequestError({ kind: "failed", message: `Signing in to ${current.spec.name} failed: ${describe(error)}` });
      }
      await this.#start(current);
    });
  }

  /** The authorization server sent back an error instead of a code (the user refused, say): the sign-in ends as failed. */
  abandonSignIn(input: { readonly state: string; readonly error: string }): ManagerResult {
    const entry = this.#takeSignIn(input.state);
    if (!entry) return { ok: false, error: UNKNOWN_SIGN_IN };
    entry.generation++;
    entry.auth = undefined;
    const code = OAUTH_ERROR.test(input.error) ? input.error : "an error";
    entry.state = { kind: "failed", error: `The sign-in didn't finish: the authorization server answered ${code}. Sign in again to retry.`, at: this.#now() };
    this.#options.log?.("an MCP server's sign-in was refused", { server: entry.spec.name, error: code });
    this.#changed();
    return { ok: true, value: this.#status(entry) };
  }

  /** The server waiting for the sign-in with this state, whose state is then used up. */
  #takeSignIn(state: string): Entry | undefined {
    if (this.#closed) return undefined;
    for (const entry of this.#entries.values()) if (entry.state.kind === "needs_auth" && entry.auth?.provider.takeState(state)) return entry;
    return undefined;
  }

  async close(): Promise<void> {
    await this.#serial(async () => {
      this.#closed = true;
      const entries = [...this.#entries.values()];
      this.#entries.clear();
      await Promise.all(entries.map((entry) => this.#stop(entry)));
      this.#changed();
    });
  }

  // ── Internals ─────────────────────────────────────────────────────────────────────

  #serial<T>(run: () => Promise<T>): Promise<T> {
    const next = this.#tail.then(run, run);
    this.#tail = next.catch(() => undefined);
    return next;
  }

  async #act(name: string, run: (entry: Entry) => Promise<void>): Promise<ManagerResult> {
    const entry = this.#entries.get(name);
    if (!entry || this.#closed) return { ok: false, error: { kind: "not_found", message: `There's no MCP server named ${name}.` } };
    try {
      await run(entry);
    } catch (error) {
      if (error instanceof ManagerRequestError) return { ok: false, error: error.detail };
      throw error;
    }
    return { ok: true, value: this.#status(entry) };
  }

  #enabled(entry: Entry): boolean {
    return entry.override ?? !entry.spec.disabled;
  }

  #now(): string {
    return new Date((this.#options.clock ?? Date.now)()).toISOString();
  }

  #status(entry: Entry): ServerStatus {
    const transport = entry.spec.transport;
    return {
      name: entry.spec.name,
      scope: entry.spec.scope,
      source: entry.spec.source,
      overridden: entry.spec.overridden,
      transport: transport.kind,
      sandboxed: transport.kind === "stdio" && transport.sandbox,
      autoApprove: entry.spec.autoApprove,
      enabledOverride: entry.override,
      state: entry.state,
      tools: (entry.live?.tools ?? []).map((tool) => ({ name: tool.name, description: tool.description ?? null })),
      schemaTokens: entry.state.kind === "connected" ? (entry.live?.schemaTokens ?? 0) : 0,
    };
  }

  #changed(): void {
    const tools: Tool[] = [];
    for (const entry of [...this.#entries.values()].sort((a, b) => (a.spec.name < b.spec.name ? -1 : 1))) {
      const live = entry.live;
      if (!live || entry.state.kind !== "connected") continue;
      for (const tool of live.tools) {
        tools.push(
          mcpTool({
            server: entry.spec.name,
            ...(entry.spec.ownerAgent ? { ownerAgent: entry.spec.ownerAgent } : {}),
            ...(entry.spec.ownerIdentity ? { ownerIdentity: entry.spec.ownerIdentity } : {}),
            tool,
            ...(this.#options.toolTimeoutMs ? { timeoutMs: this.#options.toolTimeoutMs } : {}),
            call: (input, context) => live.client.callTool(input, undefined, { signal: context.signal, timeout: this.#options.toolTimeoutMs ?? DEFAULT_MCP_TOOL_TIMEOUT_MS }),
          }),
        );
      }
    }
    this.#tools = tools;
    this.#layers = autoApproveLayers([...this.#entries.values()].filter((entry) => this.#enabled(entry)).map((entry) => entry.spec));
    for (const listener of this.#listeners) {
      try {
        listener();
      } catch (error) {
        this.#options.log?.("an MCP change listener failed", { err: error });
      }
    }
  }

  async #stop(entry: Entry): Promise<void> {
    entry.generation++;
    const live = entry.live;
    entry.live = undefined;
    entry.auth = undefined;
    entry.state = { kind: "disabled" };
    this.#changed();
    if (live) await live.close().catch((error: unknown) => this.#options.log?.("an MCP server didn't close cleanly", { server: entry.spec.name, err: error }));
  }

  async #start(entry: Entry): Promise<void> {
    const generation = ++entry.generation;
    const previous = entry.live;
    entry.live = undefined;
    entry.state = { kind: "connecting" };
    entry.stderr = "";
    this.#changed();
    if (previous) await previous.close().catch(() => undefined);
    const spec = entry.spec;
    let live: Live;
    try {
      live = await this.#connect(entry, generation);
    } catch (error) {
      if (entry.generation !== generation) return;
      const waiting = entry.auth?.authorizationUrl;
      if (error instanceof UnauthorizedError && waiting) {
        entry.state = { kind: "needs_auth", authorizationUrl: waiting };
        this.#options.log?.("an MCP server needs the user to sign in", { server: spec.name });
      } else {
        const stderr = entry.stderr.trim();
        const message = `${describe(error)}${stderr ? `\n${this.#clean(stderr)}` : ""}`;
        entry.state = { kind: "failed", error: message, at: this.#now() };
        this.#options.log?.("an MCP server failed to connect", { server: spec.name, transport: spec.transport.kind, message });
      }
      this.#changed();
      return;
    }
    if (entry.generation !== generation || this.#closed || this.#entries.get(spec.name) !== entry) {
      await live.close().catch(() => undefined);
      return;
    }
    entry.live = live;
    entry.auth = undefined;
    entry.state = { kind: "connected", since: this.#now() };
    this.#options.log?.("MCP server connected", { server: spec.name, transport: spec.transport.kind, tools: live.tools.length });
    this.#changed();
  }

  #clean(text: string): string {
    return this.#options.redact ? this.#options.redact(text) : text;
  }

  async #connect(entry: Entry, generation: number): Promise<Live> {
    const spec = entry.spec;
    const timeout = this.#options.connectTimeoutMs ?? 30_000;
    const client = new Client(this.#options.clientInfo ?? { name: "mermaide", version: "0.0.0" }, { capabilities: {} });
    const cleanup: { release: () => Promise<void> } = { release: () => Promise.resolve() };
    const release = () => cleanup.release();
    try {
      await this.#options.admit?.(spec);
      if (entry.generation !== generation || this.#closed || this.#entries.get(spec.name) !== entry) throw new Error("MCP launch was superseded during safety admission.");
      const transport = spec.transport.kind === "stdio" ? await this.#stdio(entry, (done) => (cleanup.release = done)) : await this.#http(entry);
      if (this.#options.stillAdmitted?.(spec) === false || entry.generation !== generation || this.#closed) throw new Error("MCP source changed during transport preparation; admission was revoked.");
      // The SDK's own transports don't satisfy its `Transport` under exactOptionalPropertyTypes (`sessionId?: string` vs `string | undefined`).
      await client.connect(transport as Transport, { timeout });
      const listTools = async (): Promise<ListedTool[]> => {
        if (!client.getServerCapabilities()?.tools) return [];
        const tools: ListedTool[] = [];
        let cursor: string | undefined;
        do {
          const page = await client.listTools(cursor === undefined ? undefined : { cursor }, { timeout });
          tools.push(...page.tools.map((tool) => ({ name: tool.name, description: tool.description, inputSchema: tool.inputSchema })));
          cursor = page.nextCursor;
        } while (cursor !== undefined);
        return tools;
      };
      const listed = await listTools();
      const live: Live = { client, tools: listed, schemaTokens: schemaTokens(spec.name, listed), close: () => client.close() };
      client.setNotificationHandler(ToolListChangedNotificationSchema, async () => {
        try {
          live.tools = await listTools();
          live.schemaTokens = schemaTokens(spec.name, live.tools);
          if (entry.live === live) this.#changed();
        } catch (error) {
          this.#options.log?.("an MCP server's tool list couldn't be read again", { server: spec.name, err: error });
        }
      });
      client.onclose = () => {
        void release();
        if (entry.generation !== generation || entry.live !== live) return;
        entry.live = undefined;
        const stderr = entry.stderr.trim();
        entry.state = { kind: "failed", error: `The server closed the connection.${stderr ? `\n${this.#clean(stderr)}` : ""}`, at: this.#now() };
        this.#options.log?.("an MCP server closed its connection", { server: spec.name });
        this.#changed();
      };
      return live;
    } catch (error) {
      await client.close().catch(() => undefined);
      await release();
      throw error;
    }
  }

  /** A stdio server's transport: secrets resolved, in the sandbox when it asks. `onRelease` gets the sandbox's cleanup. */
  async #stdio(entry: Entry, onRelease: (release: () => Promise<void>) => void): Promise<StdioClientTransport> {
    const spec = entry.spec;
    if (spec.transport.kind !== "stdio") throw new Error("not a stdio server");
    const stdio = spec.transport;
    const prepared = spec.literalConfig
      ? { ok: true as const, value: { names: [], args: [stdio.command, ...stdio.args], env: Object.fromEntries([...Object.entries(this.#options.baseEnv).filter(([name, value]) => typeof value === "string" && !Object.keys(stdio.env).some(key => process.platform === "win32" ? key.toLowerCase() === name.toLowerCase() : key === name)), ...Object.entries(stdio.env)]) as Record<string, string> } }
      : await this.#options.secrets.prepare({ args: [stdio.command, ...stdio.args], env: stdio.env }, this.#options.baseEnv);
    if (!prepared.ok) throw new Error(prepared.error.message);
    const target = spawnTarget(prepared.value, { cwd: spec.cwd ?? this.#options.workspace });
    const wrapped = stdio.sandbox
      ? await this.#options.sandbox.wrap(target, this.#options.profile(stdio.sandboxAllowHosts), { label: `mcp:${spec.name}` })
      : { command: target.file, args: target.args, env: target.env, cwd: target.cwd, release: () => Promise.resolve() };
    let released = false;
    const release = async () => {
      if (released) return;
      released = true;
      await wrapped.release().catch((error: unknown) => this.#options.log?.("an MCP server's sandbox wasn't cleaned up", { server: spec.name, err: error }));
    };
    onRelease(release);
    const transport = new StdioClientTransport({ command: wrapped.command, args: [...wrapped.args], env: { ...wrapped.env }, cwd: wrapped.cwd, stderr: "pipe" });
    transport.stderr?.on("data", (chunk: Buffer | string) => {
      entry.stderr = (entry.stderr + chunk.toString()).slice(-STDERR_KEPT);
    });
    return transport;
  }

  /** A Streamable HTTP server's transport: through Egress, headers' `$env:` resolved, OAuth in the keychain. */
  async #http(entry: Entry): Promise<StreamableHTTPClientTransport> {
    const spec = entry.spec;
    if (spec.transport.kind !== "http") throw new Error("not an http server");
    const http = spec.transport;
    const prepared = spec.literalConfig ? { ok: true as const, value: { env: http.headers } } : await this.#options.secrets.prepare({ env: http.headers }, {});
    if (!prepared.ok) throw new Error(prepared.error.message);
    const headers = prepared.value.env;
    const provider = new KeychainOAuthProvider({
      server: spec.name,
      url: http.url,
      keychain: this.#options.keychain,
      redirectUrl: this.#options.redirectUrl ?? (() => undefined),
      ...(this.#options.clock ? { clock: this.#options.clock } : {}),
      onAuthorize: (url) => {
        if (entry.auth) entry.auth.authorizationUrl = url.href;
      },
    });
    const transport = new StreamableHTTPClientTransport(http.url, { fetch: egressFetch(this.#options.egress, spec.name), requestInit: { headers }, authProvider: provider });
    entry.auth = { provider, transport, authorizationUrl: undefined };
    return transport;
  }
}

class ManagerRequestError extends Error {
  readonly detail: ManagerError;
  constructor(detail: ManagerError) {
    super(detail.message);
    this.detail = detail;
  }
}
