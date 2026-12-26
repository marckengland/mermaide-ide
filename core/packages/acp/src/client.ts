import * as acp from "@agentclientprotocol/sdk";
export type AcpStream = acp.Stream;
export type AcpContent = acp.ContentBlock;
export type AcpUpdate = acp.SessionNotification;
export interface AcpAuthMethod { readonly id: string; readonly name: string }
export type AcpCallback = "fs/read_text_file" | "fs/write_text_file" | "terminal/create" | "terminal/output" | "terminal/release" | "terminal/wait_for_exit" | "terminal/kill" | "session/request_permission";
export interface AcpClientOptions {
  readonly stream: AcpStream;
  readonly cwd: string;
  readonly terminal?: boolean;
  readonly update: (update: AcpUpdate) => void;
  readonly callback: (method: AcpCallback, params: Readonly<Record<string, unknown>>) => Promise<unknown>;
  readonly dispose?: () => void;
  /** Choose a method, never supply credentials. The agent owns its login UI and storage. */
  readonly authenticate?: (methods: readonly AcpAuthMethod[]) => Promise<string | undefined>;
}
/** One process lease, one remote session and at most one active prompt. No filesystem authority lives here. */
export class AcpClient {
  readonly #options: AcpClientOptions;
  readonly #connection: acp.ClientSideConnection;
  #session: string | undefined;
  #active: AbortSignal | undefined;
  #closed = false;
  #initializing = false;
  readonly #lifetime = new AbortController();
  constructor(options: AcpClientOptions) {
    this.#options = options;
    const invoke = async (method: AcpCallback, params: { sessionId: string }): Promise<never> => {
      if (this.#closed || !this.#active || this.#active.aborted || params.sessionId !== this.#session) throw new acp.RequestError(-32602, "No matching active external turn.");
      const signal = this.#active;
      const value = await options.callback(method, params as unknown as Readonly<Record<string, unknown>>);
      if (this.#closed || signal.aborted || signal !== this.#active) throw new acp.RequestError(-32602, "The external turn ended.");
      return value as never;
    };
    this.#connection = new acp.ClientSideConnection(() => ({
      sessionUpdate: params => { if (!this.#closed && this.#active && !this.#active.aborted && params.sessionId === this.#session) options.update(params); },
      requestPermission: params => invoke("session/request_permission", params),
      readTextFile: params => invoke("fs/read_text_file", params), writeTextFile: params => invoke("fs/write_text_file", params),
      createTerminal: params => invoke("terminal/create", params), terminalOutput: params => invoke("terminal/output", params),
      releaseTerminal: params => invoke("terminal/release", params), waitForTerminalExit: params => invoke("terminal/wait_for_exit", params), killTerminal: params => invoke("terminal/kill", params),
    }), options.stream);
    void this.#connection.closed.then(() => this.close());
  }
  async initialize(): Promise<void> {
    if (this.#closed || this.#session || this.#initializing) throw new Error("Initialize a fresh ACP connection only once.");
    this.#initializing = true;
    try {
      const response = await this.#wait(this.#connection.initialize({ protocolVersion: acp.PROTOCOL_VERSION, clientInfo: { name: "mermaide", version: "0.0.0" }, clientCapabilities: { fs: { readTextFile: true, writeTextFile: true }, terminal: this.#options.terminal ?? true } }));
      if (response.protocolVersion !== acp.PROTOCOL_VERSION) throw new Error("Unsupported ACP protocol version.");
      const create = () => this.#wait(this.#connection.newSession({ cwd: this.#options.cwd, mcpServers: [] }));
      let session: acp.NewSessionResponse;
      try { session = await create(); }
      catch (error) {
        if (!(error instanceof acp.RequestError) || error.code !== -32000 || !this.#options.authenticate) throw error;
        const methods = (response.authMethods ?? []).filter(method => !("type" in method && method.type === "terminal") && method.id.length > 0 && method.id.length <= 512 && method.name.length > 0 && method.name.length <= 200).slice(0, 8).map(({ id, name }) => ({ id, name }));
        if (!methods.length) throw new Error("No supported authentication method.");
        const selected = await this.#wait(this.#options.authenticate(methods), 600_000);
        if (!selected || !methods.some(method => method.id === selected)) throw new Error("Authentication was not selected.");
        await this.#wait(this.#connection.authenticate({ methodId: selected }), 600_000);
        session = await create();
      }
      if (this.#closed || !session.sessionId || session.sessionId.length > 1024) throw new Error("Invalid external session.");
      this.#session = session.sessionId;
    } catch { this.close(); throw new Error("External agent initialization failed. Check its command and own authentication setup."); }
  }
  async #wait<T>(operation: Promise<T>, timeoutMs = 20_000): Promise<T> {
    const signal = this.#lifetime.signal; signal.throwIfAborted();
    let timer: ReturnType<typeof setTimeout> | undefined, abort!: () => void;
    const cancelled = new Promise<never>((_resolve, reject) => { abort = () => reject(new Error("ACP connection closed.")); signal.addEventListener("abort", abort, { once: true }); timer = setTimeout(() => reject(new Error("ACP request timed out.")), timeoutMs); timer.unref(); });
    try { return await Promise.race([operation, cancelled]); }
    finally { clearTimeout(timer); signal.removeEventListener("abort", abort); }
  }
  async prompt(content: AcpContent[], signal: AbortSignal): Promise<acp.PromptResponse> {
    if (this.#closed) throw new Error("ACP connection is closed.");
    if (!this.#session) throw new Error("Call initialize before prompting.");
    if (this.#active) throw new Error("An ACP prompt is already active.");
    if (Buffer.byteLength(JSON.stringify(content)) > 4_000_000) throw new Error("ACP prompt exceeds transport bounds; compact or start a new conversation.");
    signal.throwIfAborted(); this.#active = signal;
    let rejectAbort: ((error: Error) => void) | undefined;
    const abort = () => { void this.#connection.cancel({ sessionId: this.#session! }).catch(() => {}); rejectAbort?.(new Error("External prompt cancelled.")); this.close(); };
    const cancelled = new Promise<never>((_resolve, reject) => { rejectAbort = reject; });
    signal.addEventListener("abort", abort, { once: true });
    try { return await Promise.race([this.#connection.prompt({ sessionId: this.#session, prompt: content }), cancelled]); }
    catch { throw new Error(signal.aborted ? "External prompt cancelled." : "External agent prompt failed. Check its own client for details; remote error bodies are not recorded."); }
    finally { signal.removeEventListener("abort", abort); this.#active = undefined; }
  }
  close(): void { if (this.#closed) return; this.#closed = true; this.#active = undefined; this.#lifetime.abort(); this.#options.dispose?.(); }
}
