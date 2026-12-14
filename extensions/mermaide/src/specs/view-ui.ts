// The Specs view (R3.4, R3.7, task 5.7): the tree of view.ts, the approve bar, and the stale banner.
// design.md asks for a "notification-style bar" on a document waiting for approval and a banner
// on one changed since, without naming a surface. VS Code gives an extension no in-editor banner
// short of replacing the text editor with a webview, so both are native: editor/title actions
// (Approve and Request Changes, or Re-approve and Regenerate Affected Sections) while such a
// document is the active editor, plus a notification with the same two buttons the first time it's
// shown in that state. Approve sends the SHA-256 of the saved text in the editor (what the user
// reviewed), so a file changed since is refused. A read-only spec gets neither. The tree's context
// menus reuse the task (5.5) and workflow (5.6) commands with the node as their target.
import { join } from "node:path";
import { SpecDocumentName, SpecIdSchema, SpecRoot } from "@mermaide/protocol";
import * as vscode from "vscode";
import { z } from "zod";
import type { SpecRef, T } from "./tasks.ts";
import { bannerFor, describeBanner, describeSpecNode, documentSha256, pendingDraft, specWorkspaceFile, type PendingDraft, type SpecActionOutcome, type SpecBanner, type SpecEntry, type SpecNode, type SpecsModel } from "./view.ts";

export const SPECS_VIEW = "mermaide.specs";
/** `approve`, `stale`, or `none`: which bar the active editor's spec document has, for editor/title `when` clauses. */
const BANNER_CONTEXT = "mermaide.specs.banner";

class SpecsTree implements vscode.TreeDataProvider<SpecNode> {
  readonly #model: SpecsModel;
  readonly #t: T;
  readonly #root: string;
  readonly #changed = new vscode.EventEmitter<SpecNode | undefined>();
  readonly onDidChangeTreeData = this.#changed.event;

  constructor(model: SpecsModel, t: T, root: string) {
    this.#model = model;
    this.#t = t;
    this.#root = root;
  }

  refresh(): void {
    this.#changed.fire(undefined);
  }

  getChildren(node?: SpecNode): SpecNode[] {
    return node ? this.#model.children(node) : this.#model.roots();
  }

  getTreeItem(node: SpecNode): vscode.TreeItem {
    const view = describeSpecNode(this.#t, node);
    const expanded = node.kind === "root" || node.kind === "tasks";
    const item = new vscode.TreeItem(view.label, view.collapsible ? (expanded ? vscode.TreeItemCollapsibleState.Expanded : vscode.TreeItemCollapsibleState.Collapsed) : vscode.TreeItemCollapsibleState.None);
    item.id = view.id;
    item.description = view.description;
    item.tooltip = view.tooltip;
    item.iconPath = new vscode.ThemeIcon(view.icon);
    item.contextValue = view.contextValue;
    item.accessibilityInformation = { label: view.accessibilityLabel };
    const file = node.kind === "document" ? node.phase.file : node.kind === "task" || node.kind === "tasks" ? node.entry.status?.phases.find((phase) => phase.document === "tasks")?.file : undefined;
    if (file) item.command = { command: "mermaide.specs.openSource", title: this.#t("Open File"), arguments: [{ href: `${file}${node.kind === "task" ? `#L${node.task.line + 1}` : ""}` }] };
    return item;
  }
}

/** A document node passed by a tree menu. */
const DocumentArgument = z.object({ spec: z.object({ id: SpecIdSchema, root: SpecRoot }), phase: z.object({ document: SpecDocumentName }) });

export function registerSpecsView(options: { readonly model: SpecsModel; readonly t: T; readonly log: (line: string) => void; readonly root: string; readonly openLink?: (href: string) => Promise<import("../chat/store.ts").CallResult> }): vscode.Disposable {
  const { model, t, log, root } = options;
  const tree = new SpecsTree(model, t, root);
  const view = vscode.window.createTreeView(SPECS_VIEW, { treeDataProvider: tree, showCollapseAll: true });
  const notified = new Set<string>();

  const relativeFile = specWorkspaceFile(root);
  const workspaceFile = (uri: vscode.Uri) => uri.scheme === "file" ? relativeFile(uri.fsPath) : undefined;
  const uriOf = (file: string) => vscode.Uri.file(join(root, ...file.split("/")));

  /** The spec document a command is about: a tree node, an editor title's Uri, or the active editor. */
  const documentOf = (argument: unknown): { readonly entry: SpecEntry; readonly document: z.infer<typeof SpecDocumentName> } | undefined => {
    // From the palette with the view focused: its selection.
    const node = DocumentArgument.safeParse(argument ?? view.selection[0]);
    if (node.success) {
      const entry = model.entry(node.data.spec);
      return entry ? { entry, document: node.data.phase.document } : undefined;
    }
    const uri = argument instanceof vscode.Uri ? argument : vscode.window.activeTextEditor?.document.uri;
    const file = uri && workspaceFile(uri);
    const found = file === undefined ? undefined : model.documentAt(file);
    return found ? { entry: found.entry, document: found.phase.document } : undefined;
  };
  const bannerOf = (argument: unknown): SpecBanner | null => {
    const found = documentOf(argument);
    return found ? bannerFor(found.entry, found.document) : null;
  };

  const report = (outcome: SpecActionOutcome, done: string): void => {
    if (outcome.ok) {
      vscode.window.setStatusBarMessage(done, 4000);
      return;
    }
    log(`[specs] ${outcome.error.message}`);
    void vscode.window.showWarningMessage(outcome.error.status === 409 ? t("The Core refused it: {0}", outcome.error.message) : outcome.error.message);
  };

  const noBar = () => void vscode.window.showInformationMessage(t("Open a spec document that's waiting for approval or changed since it was approved."));

  const draft = async (spec: SpecRef, next: PendingDraft) => {
    const outcome = await model.draft(spec, next);
    report(outcome, t("Drafting {0}.md for {1}.", next.document, spec.id));
  };

  // Approve (or re-approve) the document as it's saved in the editor: the Core refuses it (409) when the file is no longer that text.
  const approve = async (banner: SpecBanner): Promise<void> => {
    if (banner.kind === "approve" && banner.via !== "approve") {
      await vscode.commands.executeCommand(banner.via === "executePlan" ? "mermaide.specs.executePlan" : "mermaide.specs.fixBug", { spec: banner.spec });
      return;
    }
    const open = vscode.workspace.textDocuments.filter((document) => workspaceFile(document.uri) === banner.phase.file);
    const document = open[0] ?? await vscode.workspace.openTextDocument(uriOf(banner.phase.file));
    if (document.isDirty || open.some((editor) => editor.isDirty)) {
      void vscode.window.showWarningMessage(t("Save {0} first: approving records the saved text.", banner.phase.file));
      return;
    }
    const outcome = await vscode.window.withProgress({ location: { viewId: SPECS_VIEW }, title: t("Approving {0}…", banner.phase.file) }, () => model.approve(banner.spec, banner.phase.document, documentSha256(document.getText())));
    report(outcome, t("Approved {0} of {1}.", banner.phase.file, banner.spec.id));
    if (!outcome.ok || banner.kind !== "approve") return;
    const next = pendingDraft(outcome.value.spec);
    if (!next) return;
    const action = t("Draft {0}.md", next.document);
    const choice = await vscode.window.showInformationMessage(t("Approved {0}. Ask the model to draft {1}.md now or resume from Specs later?", banner.phase.file, next.document), action, t("Later"));
    if (choice === action) await draft(banner.spec, next);
  };
  const requestChanges = async (banner: SpecBanner): Promise<void> => {
    const feedback = await vscode.window.showInputBox({
      prompt: t("What should change in {0}?", banner.phase.file),
      ignoreFocusOut: true,
      validateInput: (value) => (value.trim() === "" ? t("Describe the changes.") : null),
    });
    if (feedback === undefined) return;
    const outcome = await model.requestChanges(banner.spec, banner.phase.document, feedback.trim());
    report(outcome, t("Sent your changes for {0} of {1}.", banner.phase.file, banner.spec.id));
  };
  const regenerate = async (banner: Extract<SpecBanner, { kind: "stale" }>): Promise<void> => {
    const outcome = await model.regenerate(banner.spec, banner.regenerate);
    report(outcome, t("Regenerating {0} of {1} with what the change affects.", banner.regenerate, banner.spec.id));
  };
  const run = (banner: SpecBanner, choice: string | undefined): Promise<void> | undefined => {
    const [first, second] = describeBanner(t, banner).actions;
    if (choice === first) return approve(banner);
    if (choice === second) return banner.kind === "stale" ? regenerate(banner) : requestChanges(banner);
    return undefined;
  };

  // The bar for the active editor: its editor/title actions, and a notification the first time it's in that state.
  const showBar = () => {
    const uri = vscode.window.activeTextEditor?.document.uri;
    const file = uri && workspaceFile(uri);
    const banner = file === undefined ? null : model.bannerAt(file);
    void vscode.commands.executeCommand("setContext", BANNER_CONTEXT, banner?.kind ?? "none");
    if (!banner) return;
    const key = [banner.kind, banner.spec.root, banner.spec.id, banner.phase.document, banner.phase.sha256 ?? ""].join(":");
    if (notified.has(key)) return;
    notified.add(key);
    const { message, actions } = describeBanner(t, banner);
    const shown = banner.kind === "stale" ? vscode.window.showWarningMessage(message, ...actions) : vscode.window.showInformationMessage(message, ...actions);
    void shown.then((choice) => run(banner, choice));
  };

  const render = () => {
    tree.refresh();
    const entries = model.entries ?? [];
    const waiting = entries.reduce((count, entry) => count + (entry.status?.readOnly ? 0 : (entry.status?.phases.filter((phase) => phase.status === "review" || phase.status === "stale").length ?? 0)), 0);
    view.badge = waiting > 0 ? { value: waiting, tooltip: waiting === 1 ? t("1 spec document needs your review") : t("{0} spec documents need your review", waiting) } : undefined;
    view.message = model.error ? t("Specs aren't available: {0}", model.error) : model.entries && entries.length === 0 ? t("No specs yet. Specs live in .mermaide/specs, and Kiro's in .kiro/specs.") : "";
    showBar();
  };

  const withBanner = (action: (banner: SpecBanner) => Promise<void>) => async (argument?: unknown) => {
    const banner = bannerOf(argument);
    if (!banner) return noBar();
    await action(banner);
  };

  const subscriptions: vscode.Disposable[] = [
    view,
    view.onDidChangeVisibility((event) => {
      if (event.visible) void model.refresh();
    }),
    vscode.window.onDidChangeActiveTextEditor(showBar),
    vscode.commands.registerCommand("mermaide.specs.refresh", () => model.refresh()),
    vscode.commands.registerCommand("mermaide.specs.openSource", async (raw: unknown) => {
      const parsed = z.object({ href: z.string().min(1).max(4096) }).strict().safeParse(raw);
      if (!parsed.success || !options.openLink) return;
      const result = await options.openLink(parsed.data.href);
      if (!result.ok) void vscode.window.showWarningMessage(result.error.message);
      return result;
    }),
    vscode.commands.registerCommand("mermaide.specs.draft", async (argument?: unknown) => {
      const found = documentOf(argument);
      const next = found?.entry.status && pendingDraft(found.entry.status);
      if (!found || !next || next.document !== found.document) {
        void vscode.window.showInformationMessage(t("Select the next document marked to draft in Specs."));
        return;
      }
      await draft(found.entry.ref, next);
    }),
    vscode.commands.registerCommand("mermaide.specs.approve", withBanner((banner) => (banner.kind === "approve" ? approve(banner) : Promise.resolve(noBar())))),
    vscode.commands.registerCommand("mermaide.specs.requestChanges", withBanner((banner) => (banner.kind === "approve" ? requestChanges(banner) : Promise.resolve(noBar())))),
    vscode.commands.registerCommand("mermaide.specs.reapprove", withBanner((banner) => (banner.kind === "stale" ? approve(banner) : Promise.resolve(noBar())))),
    vscode.commands.registerCommand("mermaide.specs.regenerate", withBanner((banner) => (banner.kind === "stale" ? regenerate(banner) : Promise.resolve(noBar())))),
    { dispose: model.onChange(render) },
  ];
  render();
  return vscode.Disposable.from(...subscriptions);
}
