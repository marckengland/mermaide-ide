// The VS Code side of editor integration (R35.1–R35.3): the Cmd/Ctrl+L and Cmd/Ctrl+Shift+L
// commands, the editor context submenu's quick actions, and the "Ask Mermaide to fix" quick fix
// on errors and warnings. What each one sends is built in ./requests.ts.
//
// The keybindings (package.json) take Cmd/Ctrl+L from Code-OSS's `expandLineSelection` and
// Cmd/Ctrl+Shift+L from `editor.action.selectHighlights`, in text editors only: extension
// keybindings win over the built-in defaults when both apply. Both commands stay in the palette,
// Cmd/Ctrl+F2 (`editor.action.changeAll`) still selects every occurrence, and a user keybinding
// can take either key back.
import type { ReferenceRange } from "@mermaide/protocol";
import * as vscode from "vscode";
import type { ReferenceResolver } from "../chat/references.ts";
import type { CallResult } from "../chat/store.ts";
import { QUICK_ACTIONS, surrounding, type EditorActions, type EditorDiagnostic } from "./requests.ts";

const ASK_TO_FIX = "mermaide.editor.askToFix";

/** The editor's selection as lines, or undefined when nothing is selected (the whole file is sent). */
function selectedLines(editor: vscode.TextEditor): ReferenceRange | undefined {
  const { selection } = editor;
  if (selection.isEmpty) return undefined;
  // A selection that ends at the start of a line doesn't take that line.
  const end = selection.end.character === 0 && selection.end.line > selection.start.line ? selection.end.line - 1 : selection.end.line;
  return { startLine: selection.start.line + 1, endLine: end + 1 };
}

const SEVERITY: Record<vscode.DiagnosticSeverity, EditorDiagnostic["severity"]> = {
  [vscode.DiagnosticSeverity.Error]: "error",
  [vscode.DiagnosticSeverity.Warning]: "warning",
  [vscode.DiagnosticSeverity.Information]: "info",
  [vscode.DiagnosticSeverity.Hint]: "hint",
};

function editorDiagnostic(diagnostic: vscode.Diagnostic): EditorDiagnostic {
  const code = typeof diagnostic.code === "object" ? diagnostic.code.value : diagnostic.code;
  return {
    severity: SEVERITY[diagnostic.severity],
    message: diagnostic.message,
    ...(diagnostic.source ? { source: diagnostic.source } : {}),
    ...(code === undefined ? {} : { code }),
    start: { line: diagnostic.range.start.line + 1, character: diagnostic.range.start.character + 1 },
    end: { line: diagnostic.range.end.line + 1, character: diagnostic.range.end.character + 1 },
  };
}

/** "Ask Mermaide to fix" on each error and warning under the cursor (R35.2). */
class AskToFix implements vscode.CodeActionProvider {
  static readonly kinds = [vscode.CodeActionKind.QuickFix];

  provideCodeActions(document: vscode.TextDocument, _range: vscode.Range | vscode.Selection, context: vscode.CodeActionContext): vscode.CodeAction[] {
    const fixable = context.diagnostics.filter((diagnostic) => diagnostic.severity === vscode.DiagnosticSeverity.Error || diagnostic.severity === vscode.DiagnosticSeverity.Warning);
    return fixable.map((diagnostic) => {
      const brief = diagnostic.message.split("\n")[0] ?? "";
      const title = fixable.length === 1 ? vscode.l10n.t("Ask Mermaide to fix") : vscode.l10n.t("Ask Mermaide to fix: {0}", brief.length > 60 ? `${brief.slice(0, 59)}…` : brief);
      const action = new vscode.CodeAction(title, vscode.CodeActionKind.QuickFix);
      action.diagnostics = [diagnostic];
      action.command = { command: ASK_TO_FIX, title, arguments: [document.uri, diagnostic] };
      return action;
    });
  }
}

export function registerEditorIntegration(options: { readonly actions: EditorActions; readonly references: ReferenceResolver; readonly chatView: string; readonly log: (line: string) => void }): vscode.Disposable {
  const { actions, references, chatView, log } = options;
  const focusChat = () => void vscode.commands.executeCommand(`${chatView}.focus`);
  const fail = (message: string) => {
    log(`Editor integration: ${message}`);
    void vscode.window.showErrorMessage(message);
  };
  const reason = (error: unknown) => (error instanceof Error ? error.message : String(error));
  /** The active editor's selection (or file) as a chip; undefined, with a message, when it can't be sent. */
  const selectionChip = async () => {
    const editor = vscode.window.activeTextEditor;
    if (!editor) {
      void vscode.window.showInformationMessage(vscode.l10n.t("Open a file in the editor first."));
      return undefined;
    }
    try {
      return await references.editorChip(editor.document.uri, selectedLines(editor));
    } catch (error) {
      fail(reason(error));
      return undefined;
    }
  };
  const report = (result: CallResult) => {
    if (!result.ok) fail(vscode.l10n.t("The message wasn't sent: {0}", result.error.message));
    return result;
  };
  return vscode.Disposable.from(
    vscode.commands.registerCommand("mermaide.addSelectionToChat", async () => {
      const chip = await selectionChip();
      if (!chip) return undefined;
      actions.addToChat(chip);
      focusChat();
      return chip;
    }),
    vscode.commands.registerCommand("mermaide.newSessionWithSelection", async () => {
      const chip = await selectionChip();
      if (!chip) return undefined;
      actions.newSessionWith(chip);
      focusChat();
      return chip;
    }),
    ...QUICK_ACTIONS.map(({ action, command }) =>
      vscode.commands.registerCommand(command, async () => {
        const chip = await selectionChip();
        if (!chip) return undefined;
        focusChat();
        return report(await actions.quickAction(action, chip));
      }),
    ),
    vscode.commands.registerCommand(ASK_TO_FIX, async (uri: unknown, diagnostic: unknown) => {
      if (!(uri instanceof vscode.Uri) || !(diagnostic instanceof vscode.Diagnostic)) return undefined;
      let chip: Awaited<ReturnType<ReferenceResolver["editorChip"]>>;
      try {
        const document = await vscode.workspace.openTextDocument(uri);
        chip = await references.editorChip(uri, surrounding({ startLine: diagnostic.range.start.line + 1, endLine: diagnostic.range.end.line + 1 }, document.lineCount));
      } catch (error) {
        fail(reason(error));
        return undefined;
      }
      focusChat();
      return report(await actions.fixDiagnostic({ diagnostic: editorDiagnostic(diagnostic), source: chip.source, chip }));
    }),
    vscode.languages.registerCodeActionsProvider({ scheme: "file" }, new AskToFix(), { providedCodeActionKinds: AskToFix.kinds }),
  );
}
