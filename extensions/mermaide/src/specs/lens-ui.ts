// The VS Code side of lens.ts (task 5.7): a CodeLens and a hover provider for a spec's tasks.md,
// workspace or Kiro. The lenses refresh whenever the Specs model reloads (on `mermaide.task`,
// `mermaide.spec`, and `mermaide.bugfix` events). Criterion links open requirements.md at the
// criterion's line; the hover's "Show Receipt" link is the only command it trusts.
import { join } from "node:path";
import * as vscode from "vscode";
import { taskHover, taskLenses } from "./lens.ts";
import type { T } from "./tasks.ts";
import { specWorkspaceFile, type SpecsModel } from "./view.ts";

const SELECTOR: vscode.DocumentSelector = [
  { scheme: "file", pattern: "**/.mermaide/specs/*/tasks.md" },
  { scheme: "file", pattern: "**/.kiro/specs/*/tasks.md" },
];

export function registerTaskLenses(options: { readonly model: SpecsModel; readonly t: T; readonly root: string }): vscode.Disposable {
  const { model, t, root } = options;
  const relativeFile = specWorkspaceFile(root);
  const entryOf = (uri: vscode.Uri) => {
    const file = relativeFile(uri.fsPath);
    return file === undefined ? undefined : model.tasksAt(file);
  };
  const changed = new vscode.EventEmitter<void>();
  const lenses: vscode.CodeLensProvider = {
    onDidChangeCodeLenses: changed.event,
    provideCodeLenses: (document) => {
      const entry = entryOf(document.uri);
      if (!entry) return [];
      return taskLenses(t, entry, document.getText()).map((lens) => {
        const range = new vscode.Range(lens.line, 0, lens.line, 0);
        // A lens with an empty command is plain text: the status.
        return new vscode.CodeLens(range, lens.command ? { title: lens.title, tooltip: lens.tooltip, command: lens.command.id, arguments: [lens.command.argument] } : { title: lens.title, tooltip: lens.tooltip, command: "" });
      });
    },
  };
  const hovers: vscode.HoverProvider = {
    provideHover: (document, position) => {
      const entry = entryOf(document.uri);
      if (!entry) return undefined;
      const text = taskHover(t, entry, document.getText(), position.line, {
        file: (file, line) => vscode.Uri.file(join(root, ...file.split("/"))).with({ fragment: `L${line + 1}` }).toString(),
        command: (id, argument) => `command:${id}?${encodeURIComponent(JSON.stringify([argument]))}`,
      });
      if (text === null) return undefined;
      const markdown = new vscode.MarkdownString(text);
      markdown.isTrusted = { enabledCommands: ["mermaide.specs.showReceipt"] };
      return new vscode.Hover(markdown, document.lineAt(position.line).range);
    },
  };
  return vscode.Disposable.from(changed, vscode.languages.registerCodeLensProvider(SELECTOR, lenses), vscode.languages.registerHoverProvider(SELECTOR, hovers), { dispose: model.onChange(() => changed.fire()) });
}
