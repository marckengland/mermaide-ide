// IDE diagnostics for the agent (R33.5; design: "Inside the IDE, the extension forwards
// diagnostics from Code-OSS"). The editor's language servers already run, so the Core reads their
// problems instead of starting its own: the extension sends `vscode.languages.getDiagnostics`
// changes for workspace files to `PUT /mermaide/v1/diagnostics` (the bridge adds the token; the
// Core checks Host, Origin, and token), batched, and everything again after the Core (re)starts.
// Kept free of the `vscode` module so it's testable; extension.ts feeds it.
import path from "node:path";
import type { Diagnostic, FileDiagnostics, RouteId, WebviewCallError } from "@mermaide/protocol";

/** The parts of a `vscode.Diagnostic` used here. Severity: 0 error, 1 warning, 2 information, 3 hint. */
export interface EditorDiagnostic {
  readonly severity: number;
  readonly message: string;
  readonly source?: string | undefined;
  readonly code?: string | number | { readonly value: string | number } | undefined;
  readonly range: { readonly start: { readonly line: number; readonly character: number }; readonly end: { readonly line: number; readonly character: number } };
}

type Call = (route: RouteId, request: unknown) => Promise<{ readonly ok: true; readonly value: unknown } | { readonly ok: false; readonly error: WebviewCallError }>;

const SEVERITY: readonly Diagnostic["severity"][] = ["error", "warning", "information", "hint"];
const MAX_PER_FILE = 1000;
const MAX_FILES_PER_REQUEST = 1000;

/** One editor diagnostic as the Core's `Diagnostic`. */
export function toDiagnostic(diagnostic: EditorDiagnostic): Diagnostic {
  const code = typeof diagnostic.code === "object" ? diagnostic.code.value : diagnostic.code;
  return {
    severity: SEVERITY[diagnostic.severity] ?? "error",
    message: diagnostic.message.slice(0, 4000),
    source: diagnostic.source ? diagnostic.source.slice(0, 200) : null,
    code: code === undefined ? null : String(code).slice(0, 200),
    range: { startLine: diagnostic.range.start.line, startCharacter: diagnostic.range.start.character, endLine: diagnostic.range.end.line, endCharacter: diagnostic.range.end.character },
  };
}

/** A file's diagnostics with its workspace-relative path, or undefined for a file outside the workspace. */
export function toFileDiagnostics(root: string, file: string, diagnostics: readonly EditorDiagnostic[]): FileDiagnostics | undefined {
  const relative = path.relative(root, file);
  if (relative === "" || relative.startsWith("..") || path.isAbsolute(relative)) return undefined;
  return { path: relative.split(path.sep).join("/"), diagnostics: diagnostics.slice(0, MAX_PER_FILE).map(toDiagnostic) };
}

export class DiagnosticsForwarder {
  readonly #call: Call;
  readonly #root: string;
  readonly #read: (file: string) => readonly EditorDiagnostic[];
  readonly #debounceMs: number;
  readonly #log: (line: string) => void;
  readonly #pending = new Set<string>();
  #timer: ReturnType<typeof setTimeout> | undefined;
  #sending: Promise<void> = Promise.resolve();

  constructor(options: { readonly call: Call; readonly root: string; readonly read: (file: string) => readonly EditorDiagnostic[]; readonly debounceMs?: number; readonly log?: (line: string) => void }) {
    this.#call = options.call;
    this.#root = options.root;
    this.#read = options.read;
    this.#debounceMs = options.debounceMs ?? 300;
    this.#log = options.log ?? (() => undefined);
  }

  /** Files whose diagnostics changed (`onDidChangeDiagnostics`, file URIs as paths). Sent after a short quiet period. */
  changed(files: readonly string[]): void {
    for (const file of files) this.#pending.add(file);
    if (this.#timer) clearTimeout(this.#timer);
    this.#timer = setTimeout(() => void this.flush(), this.#debounceMs);
  }

  /** Everything the editor knows, replacing what the Core had (after it started or restarted). */
  resync(all: readonly (readonly [string, readonly EditorDiagnostic[]])[]): Promise<void> {
    this.#pending.clear();
    const files = all.flatMap(([file, diagnostics]) => {
      const converted = diagnostics.length > 0 ? toFileDiagnostics(this.#root, file, diagnostics) : undefined;
      return converted ? [converted] : [];
    });
    return this.#send(files, true);
  }

  /** Send what's pending now. */
  flush(): Promise<void> {
    if (this.#timer) clearTimeout(this.#timer);
    this.#timer = undefined;
    const files = [...this.#pending].flatMap((file) => {
      const converted = toFileDiagnostics(this.#root, file, this.#read(file));
      return converted ? [converted] : [];
    });
    this.#pending.clear();
    return files.length === 0 ? this.#sending : this.#send(files, false);
  }

  dispose(): void {
    if (this.#timer) clearTimeout(this.#timer);
    this.#pending.clear();
  }

  /** One request at a time, in order, in batches. The first batch of a resync replaces; the rest add. */
  #send(files: readonly FileDiagnostics[], replace: boolean): Promise<void> {
    this.#sending = this.#sending.then(async () => {
      for (let start = 0; start === 0 || start < files.length; start += MAX_FILES_PER_REQUEST) {
        const answer = await this.#call("putDiagnostics", { body: { files: files.slice(start, start + MAX_FILES_PER_REQUEST), replace: replace && start === 0 } });
        if (!answer.ok) {
          this.#log(`diagnostics weren't sent to the Core: ${answer.error.message}`);
          return;
        }
      }
    });
    return this.#sending;
  }
}
