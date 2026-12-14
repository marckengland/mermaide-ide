// The Changes surfaces (design: "Review, diffs, and checkpoints"; R1.7): the Changes tree view,
// `mermaide-snapshot:` documents for the left side of the diff editor, CodeLens to accept or
// reject each hunk, gutter marks on lines the agent changed that aren't reviewed yet, and the
// commands behind them. Every action also works from the keyboard: the tree's context menu,
// and "Accept/Reject Change at Cursor" with their keybindings.
import { basename, dirname, relative, resolve, sep } from "node:path";
import { ReviewFile, ReviewHunk, TurnChanges } from "@mermaide/protocol";
import * as vscode from "vscode";
import { z } from "zod";
import type { CallResult } from "../chat/store.ts";
import { anchorLine, markedLines, type ChangesModel, type Decision, type HunkRef } from "./model.ts";

export const SNAPSHOT_SCHEME = "mermaide-snapshot";
export const CHANGES_VIEW = "mermaide.changes";
const HUNK_CONTEXT_KEY = "mermaide.changes.hunkAtCursor";

type T = (message: string, ...args: (string | number)[]) => string;

/** `mermaide-snapshot:/<session>/<turn>/<path>`: a file's review base, read-only. */
export function snapshotUri(sessionId: string, turnId: string, path: string): vscode.Uri {
  return vscode.Uri.from({ scheme: SNAPSHOT_SCHEME, path: `/${sessionId}/${turnId}/${path}` });
}

export function parseSnapshotUri(uri: vscode.Uri): { readonly sessionId: string; readonly turnId: string; readonly path: string } | undefined {
  const match = /^\/(ses_[0-9a-z]{26})\/(trn_[0-9a-z]{26})\/(.+)$/.exec(uri.path);
  return match?.[1] && match[2] && match[3] ? { sessionId: match[1], turnId: match[2], path: match[3] } : undefined;
}

type Node =
  | { readonly kind: "turn"; readonly turn: TurnChanges }
  | { readonly kind: "file"; readonly turn: TurnChanges; readonly file: ReviewFile }
  | { readonly kind: "hunk"; readonly turn: TurnChanges; readonly file: ReviewFile; readonly hunk: ReviewHunk }
  | { readonly kind: "skipped"; readonly turn: TurnChanges; readonly path: string };

const counts = (t: T, additions: number, deletions: number) => t("+{0} −{1}", additions, deletions);
const hunkCounts = (hunk: ReviewHunk) => ({ additions: hunk.lines.filter((line) => line.startsWith("+")).length, deletions: hunk.lines.filter((line) => line.startsWith("-")).length });

/** Which lines on disk the hunk changed (1-based), not counting its context lines. */
function hunkLabel(t: T, file: ReviewFile, hunk: ReviewHunk): string {
  if (hunk.whole) return file.binary ? t("The whole file (binary)") : t("The whole file");
  if (!hunk.lines.some((line) => line.startsWith("+"))) return t("Lines removed before line {0}", anchorLine(hunk) + 1);
  const marks = markedLines(hunk);
  const first = (marks[0] ?? 0) + 1;
  const last = (marks.at(-1) ?? 0) + 1;
  return first === last ? t("Line {0}", first) : t("Lines {0}–{1}", first, last);
}

function statusLabel(t: T, file: ReviewFile): string {
  switch (file.status) {
    case "added":
      return t("added");
    case "deleted":
      return t("deleted");
    case "modified":
      return t("changed");
    default: {
      const _exhaustive: never = file.status;
      return _exhaustive;
    }
  }
}

class ChangesTree implements vscode.TreeDataProvider<Node> {
  readonly #model: ChangesModel;
  readonly #t: T;
  readonly #root: () => vscode.Uri | undefined;
  readonly #changed = new vscode.EventEmitter<Node | undefined>();
  readonly onDidChangeTreeData = this.#changed.event;

  constructor(model: ChangesModel, t: T, root: () => vscode.Uri | undefined) {
    this.#model = model;
    this.#t = t;
    this.#root = root;
  }

  refresh(): void {
    this.#changed.fire(undefined);
  }

  getChildren(node?: Node): Node[] {
    if (!node) return this.#model.turns.map((turn) => ({ kind: "turn", turn }));
    switch (node.kind) {
      case "turn":
        return [...node.turn.files.map((file): Node => ({ kind: "file", turn: node.turn, file })), ...node.turn.skipped.map((path): Node => ({ kind: "skipped", turn: node.turn, path }))];
      case "file":
        return node.file.hunks.map((hunk) => ({ kind: "hunk", turn: node.turn, file: node.file, hunk }));
      case "hunk":
      case "skipped":
        return [];
      default: {
        const _exhaustive: never = node;
        return _exhaustive;
      }
    }
  }

  getTreeItem(node: Node): vscode.TreeItem {
    const t = this.#t;
    switch (node.kind) {
      case "turn": {
        const { turn } = node;
        const item = new vscode.TreeItem(turn.prompt.split("\n")[0] || t("Turn {0}", turn.ordinal), vscode.TreeItemCollapsibleState.Expanded);
        item.id = `turn:${turn.turnId}`;
        item.description = turn.pending === 0 ? t("reviewed") : turn.pending === 1 ? t("1 change to review") : t("{0} changes to review", turn.pending);
        item.tooltip = turn.checkpoint ? turn.prompt : t("This turn has no checkpoint, so its changes can't be reviewed here.");
        item.contextValue = turn.pending > 0 ? "mermaide.turn.pending" : "mermaide.turn";
        item.iconPath = new vscode.ThemeIcon("history");
        item.accessibilityInformation = { label: t("Turn: {0}. {1}", turn.prompt.slice(0, 120), String(item.description)) };
        return item;
      }
      case "file": {
        const { file, turn } = node;
        const folder = dirname(file.path);
        const item = new vscode.TreeItem(basename(file.path), file.hunks.length > 0 ? vscode.TreeItemCollapsibleState.Expanded : vscode.TreeItemCollapsibleState.None);
        item.id = `file:${turn.turnId}:${file.path}`;
        item.description = [folder === "." ? "" : folder, statusLabel(t, file), file.binary ? t("binary") : counts(t, file.additions, file.deletions)].filter(Boolean).join(" · ");
        const root = this.#root();
        if (root) item.resourceUri = vscode.Uri.joinPath(root, file.path);
        item.command = { command: "mermaide.changes.openDiff", title: t("Open Diff"), arguments: [{ sessionId: turn.sessionId, turnId: turn.turnId, path: file.path }] };
        item.contextValue = "mermaide.file";
        item.accessibilityInformation = { label: t("{0}, {1}, {2} to review", file.path, statusLabel(t, file), file.hunks.length) };
        return item;
      }
      case "hunk": {
        const { file, turn, hunk } = node;
        const item = new vscode.TreeItem(hunkLabel(t, file, hunk), vscode.TreeItemCollapsibleState.None);
        item.id = `hunk:${turn.turnId}:${hunk.id}`;
        const { additions, deletions } = hunkCounts(hunk);
        item.description = hunk.whole ? statusLabel(t, file) : counts(t, additions, deletions);
        if (!hunk.whole) {
          const tooltip = new vscode.MarkdownString();
          tooltip.appendCodeblock(hunk.lines.join("\n"), "diff");
          item.tooltip = tooltip;
        }
        item.command = { command: "mermaide.changes.openDiff", title: t("Open Diff"), arguments: [{ sessionId: turn.sessionId, turnId: turn.turnId, path: file.path, line: anchorLine(hunk) }] };
        item.contextValue = "mermaide.hunk";
        item.iconPath = new vscode.ThemeIcon("diff");
        item.accessibilityInformation = { label: t("Change in {0}: {1}, {2} added, {3} removed. Accept or reject it from the context menu.", file.path, hunkLabel(t, file, hunk), additions, deletions) };
        return item;
      }
      case "skipped": {
        const item = new vscode.TreeItem(basename(node.path), vscode.TreeItemCollapsibleState.None);
        item.id = `skipped:${node.turn.turnId}:${node.path}`;
        item.description = t("not reviewable: ignored or too large");
        item.tooltip = t("{0} is ignored or too large for checkpoints, so its changes can't be reviewed or undone here.", node.path);
        item.iconPath = new vscode.ThemeIcon("circle-slash");
        return item;
      }
      default: {
        const _exhaustive: never = node;
        return _exhaustive;
      }
    }
  }

  getParent(node: Node): Node | undefined {
    switch (node.kind) {
      case "turn":
        return undefined;
      case "file":
      case "skipped":
        return { kind: "turn", turn: node.turn };
      case "hunk":
        return { kind: "file", turn: node.turn, file: node.file };
      default: {
        const _exhaustive: never = node;
        return _exhaustive;
      }
    }
  }
}

class SnapshotDocuments implements vscode.TextDocumentContentProvider {
  readonly #model: ChangesModel;
  readonly #t: T;
  readonly #changed = new vscode.EventEmitter<vscode.Uri>();
  readonly onDidChange = this.#changed.event;

  constructor(model: ChangesModel, t: T) {
    this.#model = model;
    this.#t = t;
  }

  /** The review base moves when a hunk is accepted: reload the open snapshot documents. */
  refresh(): void {
    for (const document of vscode.workspace.textDocuments) if (document.uri.scheme === SNAPSHOT_SCHEME) this.#changed.fire(document.uri);
  }

  async provideTextDocumentContent(uri: vscode.Uri): Promise<string> {
    const target = parseSnapshotUri(uri);
    if (!target) return "";
    const result = await this.#model.snapshot(target.sessionId, target.turnId, target.path);
    if (!result.ok) return this.#t("This checkpoint isn't readable: {0}", result.message);
    if (result.value.binary) return this.#t("(Binary file: not shown.)");
    return result.value.content;
  }
}

class HunkLenses implements vscode.CodeLensProvider {
  readonly #model: ChangesModel;
  readonly #t: T;
  readonly #relative: (uri: vscode.Uri) => string | undefined;
  readonly #changed = new vscode.EventEmitter<void>();
  readonly onDidChangeCodeLenses = this.#changed.event;

  constructor(model: ChangesModel, t: T, relativePath: (uri: vscode.Uri) => string | undefined) {
    this.#model = model;
    this.#t = t;
    this.#relative = relativePath;
  }

  refresh(): void {
    this.#changed.fire();
  }

  provideCodeLenses(document: vscode.TextDocument): vscode.CodeLens[] {
    const path = this.#relative(document.uri);
    if (!path) return [];
    return this.#model.hunksFor(path).flatMap((ref) => {
      const line = Math.min(anchorLine(ref.hunk), Math.max(0, document.lineCount - 1));
      const range = new vscode.Range(line, 0, line, 0);
      const whole = ref.hunk.whole;
      return [
        new vscode.CodeLens(range, { title: whole ? this.#t("Accept file change") : this.#t("Accept change"), tooltip: this.#t("Keep this change and mark it reviewed"), command: "mermaide.changes.acceptHunk", arguments: [ref] }),
        new vscode.CodeLens(range, { title: whole ? this.#t("Reject file change") : this.#t("Reject change"), tooltip: this.#t("Undo this change in the file"), command: "mermaide.changes.rejectHunk", arguments: [ref] }),
      ];
    });
  }
}

// Command arguments: a CodeLens passes a HunkRef, the tree passes its node, a keybinding nothing.
const HunkRefArgument = z.object({ sessionId: z.string(), turnId: z.string(), path: z.string(), hunk: ReviewHunk });
const HunkNodeArgument = z.object({ kind: z.literal("hunk"), turn: TurnChanges, file: ReviewFile, hunk: ReviewHunk });
const TurnNodeArgument = z.object({ kind: z.literal("turn"), turn: TurnChanges });
const DiffArgument = z.object({ sessionId: z.string(), turnId: z.string(), path: z.string(), line: z.number().int().nonnegative().optional() });

function refFrom(argument: unknown): HunkRef | undefined {
  const node = HunkNodeArgument.safeParse(argument);
  if (node.success) return { sessionId: node.data.turn.sessionId, turnId: node.data.turn.turnId, path: node.data.file.path, hunk: node.data.hunk };
  const ref = HunkRefArgument.safeParse(argument);
  return ref.success ? ref.data : undefined;
}

export interface ChangesUiOptions {
  readonly model: ChangesModel;
  readonly t: T;
  /** The folder this window's Core serves. */
  readonly root: () => vscode.Uri | undefined;
  readonly log: (line: string) => void;
  readonly extensionUri: vscode.Uri;
}

/** Register the Changes view, the snapshot documents, CodeLens, gutter marks, and the commands. */
export function registerChanges(options: ChangesUiOptions): vscode.Disposable {
  const { model, t, log } = options;
  const relativePath = (uri: vscode.Uri): string | undefined => {
    const root = options.root();
    if (!root || uri.scheme !== "file") return undefined;
    const rel = relative(root.fsPath, uri.fsPath);
    if (!rel || rel.startsWith("..") || resolve(root.fsPath, rel) !== uri.fsPath) return undefined;
    return rel.split(sep).join("/");
  };
  const tree = new ChangesTree(model, t, options.root);
  const view = vscode.window.createTreeView(CHANGES_VIEW, { treeDataProvider: tree, showCollapseAll: true });
  const documents = new SnapshotDocuments(model, t);
  const lenses = new HunkLenses(model, t, relativePath);
  const decoration = vscode.window.createTextEditorDecorationType({
    gutterIconPath: vscode.Uri.joinPath(options.extensionUri, "media", "hunk-pending.svg"),
    gutterIconSize: "contain",
    overviewRulerColor: new vscode.ThemeColor("editorOverviewRuler.infoForeground"),
    overviewRulerLane: vscode.OverviewRulerLane.Left,
  });
  const hover = new vscode.MarkdownString(t("Changed by the agent and not reviewed yet. Accept or reject it with the CodeLens above the change, the Changes view, or Accept/Reject Change at Cursor."));

  const decorate = () => {
    const marked = model.marked;
    for (const editor of vscode.window.visibleTextEditors) {
      const path = relativePath(editor.document.uri);
      const lines = path ? (marked.get(path) ?? []) : [];
      editor.setDecorations(
        decoration,
        lines.map((line) => ({ range: new vscode.Range(line, 0, line, 0), hoverMessage: hover })),
      );
    }
  };
  const updateContext = () => {
    const editor = vscode.window.activeTextEditor;
    const path = editor ? relativePath(editor.document.uri) : undefined;
    const at = editor && path ? model.hunkAt(path, editor.selection.active.line) : undefined;
    void vscode.commands.executeCommand("setContext", HUNK_CONTEXT_KEY, at !== undefined);
  };
  const render = () => {
    tree.refresh();
    lenses.refresh();
    documents.refresh();
    decorate();
    updateContext();
    const pending = model.turns.reduce((total, turn) => total + turn.pending, 0);
    view.badge = pending > 0 ? { value: pending, tooltip: pending === 1 ? t("1 change to review") : t("{0} changes to review", pending) } : undefined;
    view.message = !model.sessionId ? t("Changes the agent makes in the chat's session show here.") : model.loaded && model.turns.length === 0 ? t("No changes to review in this session.") : "";
  };

  const report = async (work: Promise<CallResult>, done?: string) => {
    const result = await work;
    if (!result.ok) {
      log(`[changes] ${result.error.message}`);
      void vscode.window.showWarningMessage(result.error.message);
    } else if (done) vscode.window.setStatusBarMessage(done, 3000);
    return result;
  };
  const decide = (decision: Decision) => async (argument?: unknown) => {
    let ref = refFrom(argument) ?? refFrom(view.selection[0]);
    if (!ref) {
      const editor = vscode.window.activeTextEditor;
      const path = editor ? relativePath(editor.document.uri) : undefined;
      ref = editor && path ? model.hunkAt(path, editor.selection.active.line) : undefined;
    }
    if (!ref) {
      void vscode.window.showInformationMessage(t("There's no change to review here. Put the cursor on a changed line, or pick a change in the Changes view."));
      return;
    }
    await report(model.decide(ref, decision), decision === "accept" ? t("Change accepted.") : t("Change rejected."));
  };
  const decideAll = (decision: Decision) => async (argument?: unknown) => {
    const node = TurnNodeArgument.safeParse(argument);
    const turn = (node.success ? node.data.turn : undefined) ?? model.pendingTurn;
    if (!turn) {
      void vscode.window.showInformationMessage(t("There are no changes to review in this session."));
      return;
    }
    await report(model.decideAll(turn.sessionId, turn.turnId, decision), decision === "accept" ? t("All of the turn's changes accepted.") : t("All of the turn's changes rejected."));
  };
  const openDiff = async (argument?: unknown) => {
    const parsed = DiffArgument.safeParse(argument);
    const root = options.root();
    if (!parsed.success || !root) return;
    const target = parsed.data;
    model.focus(target.turnId, target.path);
    const right = vscode.Uri.joinPath(root, target.path);
    const file = model.file(target.turnId, target.path);
    const line = target.line ?? (file?.hunks[0] ? anchorLine(file.hunks[0]) : 0);
    const title = t("{0} (before the turn ↔ now)", basename(target.path));
    const left = snapshotUri(target.sessionId, target.turnId, target.path);
    // A deleted file has nothing on disk to show: its checkpoint copy opens on its own.
    if (file?.status === "deleted") await vscode.window.showTextDocument(left, { preview: true });
    else await vscode.commands.executeCommand("vscode.diff", left, right, title, { preview: true, selection: new vscode.Range(line, 0, line, 0) });
  };

  const subscriptions: vscode.Disposable[] = [
    view,
    decoration,
    vscode.workspace.registerTextDocumentContentProvider(SNAPSHOT_SCHEME, documents),
    vscode.languages.registerCodeLensProvider({ scheme: "file" }, lenses),
    vscode.commands.registerCommand("mermaide.changes.openDiff", openDiff),
    vscode.commands.registerCommand("mermaide.changes.acceptHunk", decide("accept")),
    vscode.commands.registerCommand("mermaide.changes.rejectHunk", decide("reject")),
    vscode.commands.registerCommand("mermaide.changes.acceptAll", decideAll("accept")),
    vscode.commands.registerCommand("mermaide.changes.rejectAll", decideAll("reject")),
    vscode.commands.registerCommand("mermaide.changes.refresh", () => model.refresh()),
    vscode.window.onDidChangeVisibleTextEditors(decorate),
    vscode.window.onDidChangeActiveTextEditor(updateContext),
    vscode.window.onDidChangeTextEditorSelection(updateContext),
    { dispose: model.onChange(render) },
  ];
  render();
  return vscode.Disposable.from(...subscriptions);
}
