// A headless LSP client (design: `lsp/`, "LSP client (headless and CLI): vscode-jsonrpc"; best-of
// A13 after Kilo's LSP client and its wait for diagnostics). One client per language server
// process, over stdio JSON-RPC. It opens the files the agent asks about, keeps them in sync with
// full-text changes, and collects `textDocument/publishDiagnostics`. Inside the IDE the Core
// uses Code-OSS's diagnostics instead (forwarded by the extension), so this runs for the CLI and
// the daemon, and when no IDE is connected.
//
// How the server process starts is the caller's (`LaunchServer`): the Core resolves `$env:`
// references, filters the environment, and wraps servers configured with `sandbox: true` in the
// OS sandbox, as for any process it starts.
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createMessageConnection, StreamMessageReader, StreamMessageWriter, type MessageConnection } from "vscode-jsonrpc/node";
import { fromLspDiagnostic, type LspDiagnostic } from "./convert.ts";
import type { Diagnostic } from "@mermaide/protocol";

export interface LspServerConfig {
  /** A short name: `typescript`, `pyright`. */
  readonly id: string;
  readonly command: string;
  readonly args: readonly string[];
  /** File extensions it serves, with the dot. */
  readonly extensions: readonly string[];
  /** The LSP language id for an extension (default: the extension without its dot). */
  readonly languageIds?: Readonly<Record<string, string>>;
  readonly env?: Readonly<Record<string, string>>;
  readonly initializationOptions?: unknown;
  /** Start it inside the OS sandbox (workspace profile, no network). Off by default: many servers write caches in the home folder. */
  readonly sandbox?: boolean;
}

/** A started server process: its stdio, and how to let go of it once it exited. */
export interface LaunchedServer {
  readonly stdin: NodeJS.WritableStream;
  readonly stdout: NodeJS.ReadableStream;
  readonly stderr?: NodeJS.ReadableStream | null;
  kill(): void;
  /** Resolves when the process has exited. */
  readonly exited: Promise<void>;
}

export type LaunchServer = (config: LspServerConfig, root: string) => Promise<LaunchedServer>;

interface OpenFile {
  version: number;
  text: string;
}

interface Waiter {
  readonly resolve: (diagnostics: readonly Diagnostic[]) => void;
  readonly reject: (error: Error) => void;
  readonly after: number;
  readonly version?: number;
}

export class LspClient {
  readonly config: LspServerConfig;
  readonly root: string;
  readonly #server: LaunchedServer;
  readonly #connection: MessageConnection;
  readonly #open = new Map<string, OpenFile>();
  readonly #diagnostics = new Map<string, readonly Diagnostic[]>();
  /** Per URI: how many publishes arrived, and who waits for the next one. */
  readonly #published = new Map<string, number>();
  readonly #waiters = new Map<string, Waiter[]>();
  readonly #versions = new Map<string, number>();
  readonly #operations = new Map<string, Promise<void>>();
  #closed = false;

  private constructor(config: LspServerConfig, root: string, server: LaunchedServer, connection: MessageConnection) {
    this.config = config;
    this.root = root;
    this.#server = server;
    this.#connection = connection;
  }

  /** Start the server and complete the LSP handshake. */
  static async start(input: { readonly config: LspServerConfig; readonly root: string; readonly launch: LaunchServer; readonly timeoutMs?: number }): Promise<LspClient> {
    const server = await input.launch(input.config, input.root);
    const connection = createMessageConnection(new StreamMessageReader(server.stdout), new StreamMessageWriter(server.stdin));
    const client = new LspClient(input.config, input.root, server, connection);
    connection.onNotification("textDocument/publishDiagnostics", (params: { readonly uri: string; readonly diagnostics: readonly LspDiagnostic[]; readonly version?: number }) => client.#onDiagnostics(params.uri, params.diagnostics, params.version));
    // Servers ask for configuration and register capabilities; an empty answer is fine for both.
    connection.onRequest("workspace/configuration", (params: { readonly items?: readonly unknown[] }) => (params.items ?? []).map(() => null));
    connection.onRequest("client/registerCapability", () => null);
    connection.onRequest("window/workDoneProgress/create", () => null);
    connection.listen();
    void server.exited.then(() => {
      client.#closed = true;
      client.#wakeAll();
    });
    const rootUri = pathToFileURL(input.root).href;
    try {
      await withTimeout(
        connection.sendRequest("initialize", {
          processId: process.pid,
          clientInfo: { name: "mermaide" },
          rootUri,
          workspaceFolders: [{ uri: rootUri, name: path.basename(input.root) }],
          capabilities: { textDocument: { synchronization: { didSave: false }, publishDiagnostics: { relatedInformation: false, versionSupport: true } }, workspace: { configuration: true, workspaceFolders: true } },
          initializationOptions: input.config.initializationOptions ?? null,
        }),
        input.timeoutMs ?? 30_000,
        `${input.config.id} didn't answer initialize`,
      );
      await connection.sendNotification("initialized", {});
    } catch (error) {
      connection.dispose();
      server.kill();
      throw error;
    }
    return client;
  }

  get closed(): boolean {
    return this.#closed;
  }

  /** Open a file (or send its current text again), then wait up to `timeoutMs` for its next diagnostics. */
  async diagnose(file: string, options: { readonly timeoutMs?: number } = {}): Promise<readonly Diagnostic[]> {
    return this.#withFile(file, async () => this.#diagnoseContent(file, await readFile(file, "utf8"), options));
  }

  async diagnoseText(file: string, text: string, options: { readonly timeoutMs?: number } = {}): Promise<readonly Diagnostic[]> {
    return this.#withFile(file, async () => {
      const uri = pathToFileURL(file).href;
      const prior = this.#open.get(uri)?.text;
      const priorDiagnostics = this.#diagnostics.get(uri);
      try { return await this.#diagnoseContent(file, text, options, true); }
      finally {
        if (prior !== undefined) {
          try { await this.#diagnoseContent(file, prior, options); }
          finally { if (priorDiagnostics !== undefined) this.#diagnostics.set(uri, priorDiagnostics); else this.#diagnostics.delete(uri); }
        } else {
          try { await this.#connection.sendNotification("textDocument/didClose", { textDocument: { uri } }); }
          finally { this.#open.delete(uri); this.#diagnostics.delete(uri); }
        }
      }
    });
  }

async #withFile<T>(file: string, run: () => Promise<T>): Promise<T> {
    const uri = pathToFileURL(file).href;
    const previous = this.#operations.get(uri) ?? Promise.resolve();
    let release!: () => void;
    const pending = new Promise<void>((resolve) => { release = resolve; });
    const current = previous.then(() => pending); this.#operations.set(uri, current);
    await previous;
    try { return await run(); }
    finally { release(); if (this.#operations.get(uri) === current) this.#operations.delete(uri); }
  }

  async #diagnoseContent(file: string, text: string, options: { readonly timeoutMs?: number }, requireVersion = false): Promise<readonly Diagnostic[]> {
    if (this.#closed) throw new Error(`The ${this.config.id} language server has stopped.`);
    const uri = pathToFileURL(file).href;
    const after = this.#published.get(uri) ?? 0;
    const version = (this.#versions.get(uri) ?? 0) + 1;
    this.#versions.set(uri, version);
    const waiting = this.#waitForPublish(uri, after, options.timeoutMs ?? 10_000, requireVersion ? version : undefined);
    // The server can fail while sendNotification is pending; consume rejection immediately.
    void waiting.catch(() => undefined);
    const open = this.#open.get(uri);
    if (!open) {
      this.#open.set(uri, { version, text });
      await this.#connection.sendNotification("textDocument/didOpen", { textDocument: { uri, languageId: this.#languageId(file), version, text } });
    } else {
      open.version = version; open.text = text;
      await this.#connection.sendNotification("textDocument/didChange", { textDocument: { uri, version }, contentChanges: [{ text }] });
    }
    return await waiting;
  }

  /** Every file's last diagnostics, by absolute path. */
  all(): ReadonlyMap<string, readonly Diagnostic[]> {
    const out = new Map<string, readonly Diagnostic[]>();
    for (const [uri, diagnostics] of this.#diagnostics) if (uri.startsWith("file:")) out.set(fileURLToPath(uri), diagnostics);
    return out;
  }

  async stop(): Promise<void> {
    if (!this.#closed) {
      try {
        await withTimeout(this.#connection.sendRequest("shutdown"), 3_000, "shutdown timed out");
        await this.#connection.sendNotification("exit");
      } catch {
        // It's stopping anyway.
      }
    }
    this.#connection.dispose();
    this.#server.kill();
    await withTimeout(this.#server.exited, 3_000, "exit timed out").catch(() => undefined);
    this.#closed = true;
    this.#wakeAll();
  }

  #languageId(file: string): string {
    const extension = path.extname(file);
    return this.config.languageIds?.[extension] ?? extension.slice(1);
  }

  #onDiagnostics(uri: string, diagnostics: readonly LspDiagnostic[], version?: number): void {
    const open = this.#open.get(uri);
    if (this.#versions.has(uri) && (!open || version !== undefined && version !== open.version)) return;
    const converted = diagnostics.map(fromLspDiagnostic);
    const waiters = [...(this.#waiters.get(uri) ?? [])];
    if (version !== undefined || !waiters.some((waiter) => waiter.version !== undefined)) this.#diagnostics.set(uri, converted);
    const count = (this.#published.get(uri) ?? 0) + 1; this.#published.set(uri, count);
    for (const waiter of waiters) {
      if (count <= waiter.after) continue;
      if (waiter.version !== undefined && version === undefined) waiter.reject(new Error("Staged syntax validation requires versioned diagnostics; this server published no document version."));
      else if (waiter.version === undefined || waiter.version === version) waiter.resolve(converted);
    }
  }

  #waitForPublish(uri: string, after: number, timeoutMs: number, version?: number): Promise<readonly Diagnostic[]> {
    return new Promise((resolve, reject) => {
      let done = false;
      const cleanup = () => {
        if (done) return false;
        done = true; clearTimeout(timer);
        const remaining = (this.#waiters.get(uri) ?? []).filter((entry) => entry !== waiter);
        if (remaining.length) this.#waiters.set(uri, remaining); else this.#waiters.delete(uri);
        return true;
      };
      const waiter: Waiter = { after, ...(version !== undefined ? { version } : {}), resolve: (diagnostics) => { if (cleanup()) resolve(diagnostics); }, reject: (error) => { if (cleanup()) reject(error); } };
      const timer = setTimeout(() => waiter.reject(new Error(`Diagnostics timed out for ${fileURLToPath(uri)}; validation is unavailable.`)), timeoutMs);
      const waiters = this.#waiters.get(uri) ?? []; waiters.push(waiter); this.#waiters.set(uri, waiters);
    });
  }

  #wakeAll(): void {
    for (const waiters of [...this.#waiters.values()]) for (const waiter of [...waiters]) waiter.reject(new Error(`The ${this.config.id} language server stopped before publishing diagnostics.`));
    this.#waiters.clear();
  }
}

function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(message)), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error instanceof Error ? error : new Error(String(error)));
      },
    );
  });
}
