import type { Diagnostic, DiagnosticSeverity } from "@mermaide/protocol";

/** The fields of an LSP `Diagnostic` the Core uses (LSP 3.17). */
export interface LspDiagnostic {
  readonly range: { readonly start: { readonly line: number; readonly character: number }; readonly end: { readonly line: number; readonly character: number } };
  /** 1 error, 2 warning, 3 information, 4 hint; absent means error (the client decides; we pick the strictest). */
  readonly severity?: number;
  readonly code?: string | number | null;
  readonly source?: string | null;
  readonly message: string;
}

const SEVERITIES: Readonly<Record<number, DiagnosticSeverity>> = { 1: "error", 2: "warning", 3: "information", 4: "hint" };

export function fromLspDiagnostic(diagnostic: LspDiagnostic): Diagnostic {
  return {
    severity: SEVERITIES[diagnostic.severity ?? 1] ?? "error",
    message: diagnostic.message.slice(0, 4000),
    source: diagnostic.source ? diagnostic.source.slice(0, 200) : null,
    code: diagnostic.code === undefined || diagnostic.code === null ? null : String(diagnostic.code).slice(0, 200),
    range: { startLine: diagnostic.range.start.line, startCharacter: diagnostic.range.start.character, endLine: diagnostic.range.end.line, endCharacter: diagnostic.range.end.character },
  };
}

/** One line per diagnostic, as the model reads them: `path:line:col severity [source code] message` (1-based positions). */
export function formatDiagnostics(file: string, diagnostics: readonly Diagnostic[]): string[] {
  return diagnostics.map((diagnostic) => {
    const tag = [diagnostic.source, diagnostic.code].filter(Boolean).join(" ");
    return `${file}:${diagnostic.range.startLine + 1}:${diagnostic.range.startCharacter + 1} ${diagnostic.severity}${tag ? ` [${tag}]` : ""} ${diagnostic.message.replace(/\s*\n\s*/g, " ")}`;
  });
}
