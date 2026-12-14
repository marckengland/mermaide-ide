// Language servers the headless client knows (best-of A13, after Kilo's registry; a starting set,
// and config can add more in task 4.1), started on first use for a file of theirs, and the
// diagnostics hub the agent reads from: Code-OSS's diagnostics when the IDE forwards them, the
// headless client's otherwise.
import { spawn } from "node:child_process";
import { accessSync, constants } from "node:fs";
import path from "node:path";
import type { Diagnostic, FileDiagnostics } from "@mermaide/protocol";
import { LspClient, type LaunchedServer, type LaunchServer, type LspServerConfig } from "./client.ts";

export const BUILTIN_SERVERS: readonly LspServerConfig[] = [
  {
    id: "typescript",
    command: "typescript-language-server",
    args: ["--stdio"],
    extensions: [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"],
    languageIds: { ".ts": "typescript", ".mts": "typescript", ".cts": "typescript", ".tsx": "typescriptreact", ".js": "javascript", ".mjs": "javascript", ".cjs": "javascript", ".jsx": "javascriptreact" },
  },
  { id: "pyright", command: "pyright-langserver", args: ["--stdio"], extensions: [".py", ".pyi"], languageIds: { ".py": "python", ".pyi": "python" } },
  { id: "gopls", command: "gopls", args: [], extensions: [".go"], languageIds: { ".go": "go" } },
  { id: "rust-analyzer", command: "rust-analyzer", args: [], extensions: [".rs"], languageIds: { ".rs": "rust" } },
];

/** Find a command on PATH (or take an absolute path as is). */
export function onPath(command: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  const candidates = path.isAbsolute(command) ? [command] : (env.PATH ?? "").split(path.delimiter).filter(Boolean).map((dir) => path.join(dir, command));
  for (const candidate of candidates) {
    try {
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {
      // Not here.
    }
  }
  return undefined;
}

/** Start a server as a plain child process. The Core passes its own launcher (secrets, filtered env, the sandbox when asked). */
export const spawnServer: LaunchServer = (config, root) => {
  const child = spawn(config.command, [...config.args], { cwd: root, env: { ...process.env, ...config.env }, stdio: ["pipe", "pipe", "pipe"] });
  return new Promise<LaunchedServer>((resolve, reject) => {
    child.once("error", reject);
    child.once("spawn", () => {
      child.stderr.resume();
      resolve({ stdin: child.stdin, stdout: child.stdout, stderr: child.stderr, kill: () => void child.kill("SIGKILL"), exited: new Promise((done) => child.once("exit", () => done())) });
    });
  });
};

export type LspDiagnoseResult = { readonly kind: "ok"; readonly diagnostics: readonly Diagnostic[]; readonly server: string } | { readonly kind: "no_server"; readonly message: string };

export class LspService {
  readonly root: string;
  readonly #servers: readonly LspServerConfig[];
  readonly #launch: LaunchServer;
  readonly #clients = new Map<string, Promise<LspClient>>();
  readonly #env: NodeJS.ProcessEnv;

  constructor(options: { readonly root: string; readonly servers?: readonly LspServerConfig[]; readonly launch?: LaunchServer; readonly env?: NodeJS.ProcessEnv }) {
    this.root = options.root;
    this.#servers = options.servers ?? BUILTIN_SERVERS;
    this.#launch = options.launch ?? spawnServer;
    this.#env = options.env ?? process.env;
  }

  /** The server for a file, by extension, whose command is installed. */
  serverFor(file: string): { readonly config: LspServerConfig } | { readonly missing: readonly LspServerConfig[] } {
    const extension = path.extname(file).toLowerCase();
    const matching = this.#servers.filter((server) => server.extensions.includes(extension));
    const installed = matching.find((server) => onPath(server.command, this.#env) !== undefined);
    return installed ? { config: installed } : { missing: matching };
  }

  /** Open the file in its language server (started on first use) and return its diagnostics. */
  async diagnoseText(file: string, text: string, options: { readonly timeoutMs?: number } = {}): Promise<LspDiagnoseResult> {
    const found = this.serverFor(file);
    if ("missing" in found) return { kind: "no_server", message: "No language server is available for staged syntax validation." };
    const client = await this.#client(found.config);
    return { kind: "ok", diagnostics: await client.diagnoseText(file, text, options), server: found.config.id };
  }

  async diagnose(file: string, options: { readonly timeoutMs?: number } = {}): Promise<LspDiagnoseResult> {
    const found = this.serverFor(file);
    if ("missing" in found) {
      const names = found.missing.map((server) => server.command);
      return { kind: "no_server", message: names.length === 0 ? `No language server is configured for ${path.extname(file) || "files without an extension"}.` : `No language server for ${path.extname(file)} is installed (${names.join(" or ")} isn't on PATH).` };
    }
    const client = await this.#client(found.config);
    return { kind: "ok", diagnostics: await client.diagnose(file, options), server: found.config.id };
  }

  /** Every file's last diagnostics from the running servers, by absolute path. */
  async known(): Promise<ReadonlyMap<string, readonly Diagnostic[]>> {
    const out = new Map<string, readonly Diagnostic[]>();
    for (const pending of this.#clients.values()) {
      const client = await pending.catch(() => undefined);
      for (const [file, diagnostics] of client?.all() ?? []) out.set(file, diagnostics);
    }
    return out;
  }

  async close(): Promise<void> {
    const clients = [...this.#clients.values()];
    this.#clients.clear();
    await Promise.all(clients.map(async (pending) => (await pending.catch(() => undefined))?.stop()));
  }

  #client(config: LspServerConfig): Promise<LspClient> {
    const existing = this.#clients.get(config.id);
    if (existing) {
      return existing.then(
        (client) => (client.closed ? this.#restart(config) : client),
        () => this.#restart(config),
      );
    }
    return this.#restart(config);
  }

  #restart(config: LspServerConfig): Promise<LspClient> {
    const started = LspClient.start({ config, root: this.root, launch: this.#launch });
    this.#clients.set(config.id, started);
    return started;
  }
}

/**
 * The diagnostics the agent sees. When the IDE forwards Code-OSS's diagnostics, those are the
 * truth for every file (the editor's language servers already run); without an IDE, the
 * headless client's are used. Paths are workspace-relative.
 */
export class DiagnosticsHub {
  readonly #ide = new Map<string, readonly Diagnostic[]>();
  #ideSeen = false;

  /** Take the IDE's diagnostics for these files, or for every file with `replace`. Returns what it kept. */
  putFromIde(input: { readonly files: readonly FileDiagnostics[]; readonly replace: boolean }): { readonly files: number; readonly diagnostics: number } {
    if (input.replace) this.#ide.clear();
    this.#ideSeen = true;
    let files = 0;
    let count = 0;
    for (const file of input.files) {
      // A path outside the workspace isn't the agent's to see.
      const key = normalize(file.path);
      if (key === undefined) continue;
      if (file.diagnostics.length === 0) this.#ide.delete(key);
      else this.#ide.set(key, file.diagnostics);
      files += 1;
      count += file.diagnostics.length;
    }
    return { files, diagnostics: count };
  }

  /** Whether the IDE has sent diagnostics since the Core started. */
  get fromIde(): boolean {
    return this.#ideSeen;
  }

  ideFile(file: string): readonly Diagnostic[] {
    const key = normalize(file);
    return key === undefined ? [] : (this.#ide.get(key) ?? []);
  }

  ideAll(): ReadonlyMap<string, readonly Diagnostic[]> {
    return this.#ide;
  }
}

/** A workspace-relative path with forward slashes, or undefined for one that leaves the workspace. */
function normalize(file: string): string | undefined {
  const posix = path.posix.normalize(file.replaceAll("\\", "/"));
  if (posix.startsWith("../") || posix === ".." || path.posix.isAbsolute(posix)) return undefined;
  return posix.replace(/^\.\//, "");
}
