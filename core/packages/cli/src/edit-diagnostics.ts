import path from "node:path";
import type { LspService } from "@mermaide/lsp";
import type { EditDiagnostic } from "@mermaide/tools";

/** Staged validation never changes a file. Unsupported languages report unavailable. */
export function editDiagnostics(lsp: LspService): (file: string, text: string) => Promise<{ errors: EditDiagnostic[]; available: boolean }> {
  return async (file, text) => {
    if (path.extname(file) === ".json") {
      try { JSON.parse(text); return { errors: [], available: true }; }
      catch (error) { return { errors: [{ line: 0, character: 0, message: error instanceof Error ? error.message : "Invalid JSON.", code: "json-syntax", syntax: true }], available: true }; }
    }
    try {
      const result = await lsp.diagnoseText(file, text, { timeoutMs: 2000 });
      if (result.kind !== "ok") return { errors: [], available: false };
      return { available: true, errors: result.diagnostics.filter((diagnostic) => diagnostic.severity === "error").map((diagnostic) => ({ line: diagnostic.range.startLine, character: diagnostic.range.startCharacter, message: diagnostic.message, ...(diagnostic.code == null ? {} : { code: diagnostic.code }), syntax: /^\d+$/.test(diagnostic.code ?? "") && Number(diagnostic.code) >= 1000 && Number(diagnostic.code) < 2000 && /typescript|javascript|tsserver/.test(diagnostic.source ?? result.server) })) };
    } catch { return { errors: [], available: false }; }
  };
}
