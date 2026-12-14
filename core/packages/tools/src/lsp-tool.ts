// The `lsp` tool: language-server diagnostics for a file, or every problem known so far (R33.5;
// design: "Diagnostics"). Inside the IDE they're Code-OSS's, forwarded by the extension; in the
// CLI and daemon, or before the IDE has sent any, the headless LSP client opens the file in its
// language server and waits for its diagnostics.
import path from "node:path";
import type { Tool } from "@mermaide/engine";
import { formatDiagnostics, type DiagnosticsHub, type LspService } from "@mermaide/lsp";
import type { Diagnostic } from "@mermaide/protocol";
import { z } from "zod";
import type { Workspace } from "./paths.ts";

const MAX_LINES = 200;
const LspArgs = z.object({ path: z.string().min(1).max(4096).optional() }).strict();

export function lspTool(options: { readonly workspace: Workspace; readonly hub: DiagnosticsHub; readonly lsp?: LspService; readonly timeoutMs?: number }): Tool {
  const { workspace, hub } = options;
  const listing = (entries: Iterable<readonly [string, readonly Diagnostic[]]>, header: string): string => {
    const lines = [...entries].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).flatMap(([file, diagnostics]) => formatDiagnostics(file, diagnostics.filter((diagnostic) => diagnostic.severity === "error" || diagnostic.severity === "warning")));
    if (lines.length === 0) return `${header}: no errors or warnings.`;
    return [`${header}:`, ...lines.slice(0, MAX_LINES), ...(lines.length > MAX_LINES ? [`(${lines.length - MAX_LINES} more)`] : [])].join("\n");
  };
  return {
    name: "lsp",
    description: "Language-server diagnostics (errors, warnings) for a file, or with no path every error and warning known so far. Check a file after you change it.",
    inputSchema: { type: "object", properties: { path: { type: "string", description: "The file, relative to the workspace root." } }, additionalProperties: false },
    effect: "read-only",
    timeoutMs: 60_000,
    permissions(args) {
      const parsed = LspArgs.safeParse(args ?? {});
      return parsed.success ? [{ kind: "read", target: parsed.data.path ?? ".", cwd: workspace.root }] : undefined;
    },
    async run(args) {
      const parsed = LspArgs.safeParse(args ?? {});
      if (!parsed.success) return { output: `The lsp tool takes {"path": "…"} or nothing: ${parsed.error.issues.map((issue) => issue.message).join("; ")}`, isError: true };
      if (parsed.data.path === undefined) {
        if (hub.fromIde) return { output: listing(hub.ideAll(), "Problems in the editor") };
        const known = (await options.lsp?.known()) ?? new Map<string, readonly Diagnostic[]>();
        return { output: listing([...known].map(([file, diagnostics]) => [workspace.display(file), diagnostics] as const), "Problems from the language servers") };
      }
      const absolute = workspace.resolve(parsed.data.path);
      const shown = workspace.display(absolute);
      if (hub.fromIde) {
        const diagnostics = hub.ideFile(shown);
        return { output: diagnostics.length === 0 ? `${shown}: no problems in the editor.` : [`${shown} (from the editor):`, ...formatDiagnostics(shown, diagnostics)].join("\n") };
      }
      if (!options.lsp) return { output: "No language servers are available in this Core.", isError: true };
      const result = await options.lsp.diagnose(absolute, options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }).catch((error: unknown) => ({ kind: "failed" as const, message: error instanceof Error ? error.message : String(error) }));
      if (result.kind === "no_server") return { output: result.message };
      if (result.kind === "failed") return { output: `The language server for ${path.extname(shown)} failed: ${result.message}`, isError: true };
      return { output: result.diagnostics.length === 0 ? `${shown}: no problems (${result.server}).` : [`${shown} (${result.server}):`, ...formatDiagnostics(shown, result.diagnostics)].join("\n") };
    },
  };
}
