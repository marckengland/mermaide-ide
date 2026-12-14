// The Hooks view (R5, task 4.6): a tree of the Core's hooks by scope and trigger with their status
// (enabled, read-only, last run), the hook files that don't load, and the starter quality gates;
// and the commands behind it: open the file at the hook, enable, disable, run now (command
// hooks), delete, add a starter gate, the guided form, and creating a hook from a description
// (shown as a diff before anything is written). Every action is in the item's context menu and
// the command palette, so it all works from the keyboard.
import { basename } from "node:path";
import type { ConfigScope, SessionId } from "@mermaide/protocol";
import * as vscode from "vscode";
import type { CallResult, CoreCall } from "../chat/store.ts";
import { createHookFromDescription } from "./draft.ts";
import { describeNode, hookLine, runSummary, scopeLabel, type HookNode, type HooksModel } from "./model.ts";

export const HOOKS_VIEW = "mermaide.hooks";
export const DRAFT_SCHEME = "mermaide-hook-draft";

type T = (message: string, ...args: (string | number)[]) => string;

class HooksTree implements vscode.TreeDataProvider<HookNode> {
  readonly #model: HooksModel;
  readonly #t: T;
  readonly #changed = new vscode.EventEmitter<HookNode | undefined>();
  readonly onDidChangeTreeData = this.#changed.event;

  constructor(model: HooksModel, t: T) {
    this.#model = model;
    this.#t = t;
  }

  refresh(): void {
    this.#changed.fire(undefined);
  }

  getChildren(node?: HookNode): HookNode[] {
    return node ? this.#model.children(node) : this.#model.roots();
  }

  getTreeItem(node: HookNode): vscode.TreeItem {
    const view = describeNode(this.#t, node);
    const item = new vscode.TreeItem(view.label, view.collapsible ? vscode.TreeItemCollapsibleState.Expanded : vscode.TreeItemCollapsibleState.None);
    item.id = view.id;
    item.description = view.description;
    item.tooltip = view.tooltip;
    item.iconPath = new vscode.ThemeIcon(view.icon);
    item.contextValue = view.contextValue;
    item.accessibilityInformation = { label: view.accessibilityLabel };
    if (node.kind === "hook") item.command = { command: "mermaide.hooks.openFile", title: this.#t("Open Hook File"), arguments: [node] };
    if (node.kind === "problem") item.command = { command: "vscode.open", title: this.#t("Open File"), arguments: [vscode.Uri.file(node.problem.file)] };
    return item;
  }
}

/** Drafted hook files for the diff editor's right side (and an empty left side for a new file). */
class DraftDocuments implements vscode.TextDocumentContentProvider {
  readonly #contents = new Map<string, string>();
  #next = 0;

  add(name: string, content: string): vscode.Uri {
    const uri = vscode.Uri.from({ scheme: DRAFT_SCHEME, path: `/${++this.#next}/${name}` });
    this.#contents.set(uri.toString(), content);
    return uri;
  }

  forget(uri: vscode.Uri): void {
    this.#contents.delete(uri.toString());
  }

  provideTextDocumentContent(uri: vscode.Uri): string {
    return this.#contents.get(uri.toString()) ?? "";
  }
}

export interface HooksUiOptions {
  readonly model: HooksModel;
  readonly call: CoreCall;
  readonly t: T;
  readonly log: (line: string) => void;
  /** The guided form (a webview panel). */
  readonly openForm: () => void;
  /** The chat's active session, for drafts. */
  readonly session: () => SessionId | null;
  /** The workspace folder, whose hook folders are watched for edits made outside the view. */
  readonly root: string;
}

/** Command arguments from the tree: a node. From the palette: nothing, so the selection is used. */
const nodeOf = <K extends HookNode["kind"]>(kind: K, argument: unknown, selection: readonly HookNode[]): Extract<HookNode, { kind: K }> | undefined => {
  const candidates = [argument, ...selection];
  for (const candidate of candidates) {
    if (typeof candidate === "object" && candidate !== null && "kind" in candidate && candidate.kind === kind) return candidate as Extract<HookNode, { kind: K }>;
  }
  return undefined;
};

export function registerHooks(options: HooksUiOptions) {
  const { model, t, log } = options;
  const tree = new HooksTree(model, t);
  const view = vscode.window.createTreeView(HOOKS_VIEW, { treeDataProvider: tree, showCollapseAll: true });
  const refresh = () => { if (view.visible) return model.refresh(); };
  const drafts = new DraftDocuments();
  const render = () => {
    tree.refresh();
    const problems = model.list?.problems.length ?? 0;
    view.badge = problems > 0 ? { value: problems, tooltip: problems === 1 ? t("1 hook problem") : t("{0} hook problems", problems) } : undefined;
    view.message = model.error ? t("Hooks aren't available: {0}", model.error) : model.list && model.list.hooks.length === 0 ? t("No hooks yet. Add a starter gate, use the form, or describe one.") : "";
  };
  const report = async (work: Promise<CallResult>, done: string): Promise<CallResult> => {
    const result = await work;
    if (!result.ok) {
      log(`[hooks] ${result.error.message}`);
      void vscode.window.showWarningMessage(result.error.message);
    } else vscode.window.setStatusBarMessage(done, 3000);
    return result;
  };
  const pickScope = async (): Promise<ConfigScope | undefined> => {
    const picked = await vscode.window.showQuickPick(
      [
        { label: scopeLabel(t, "workspace"), description: t("This workspace's .mermaide/hooks"), scope: "workspace" as const },
        { label: scopeLabel(t, "user"), description: t("Your ~/.mermaide/hooks, for every workspace"), scope: "user" as const },
      ],
      { placeHolder: t("Where should the hook go?") },
    );
    return picked?.scope;
  };
  const selected = () => view.selection;

  const openFile = async (argument?: unknown) => {
    const node = nodeOf("hook", argument, selected());
    if (!node) return;
    const document = await vscode.workspace.openTextDocument(vscode.Uri.file(node.hook.file));
    const line = hookLine(document.getText(), node.hook);
    await vscode.window.showTextDocument(document, { selection: new vscode.Range(line, 0, line, 0), preview: true });
  };
  const setEnabled = (enabled: boolean) => async (argument?: unknown) => {
    const node = nodeOf("hook", argument, selected());
    if (!node) return;
    await report(model.setEnabled(node.hook, enabled), enabled ? t("Hook {0} enabled.", node.hook.name) : t("Hook {0} disabled.", node.hook.name));
  };
  const run = async (argument?: unknown) => {
    const node = nodeOf("hook", argument, selected());
    if (!node) return;
    const result = await vscode.window.withProgress({ location: { viewId: HOOKS_VIEW }, title: t("Running {0}…", node.hook.name) }, () => model.run(node.hook));
    if (!result.ok) {
      void vscode.window.showWarningMessage(result.error.message);
      return;
    }
    const ran = result.value;
    log(`[hooks] ran ${ran.id}: ${ran.result}${ran.code === null ? "" : ` (exit ${ran.code})`}\n${ran.stdout}${ran.stderr ? `\n${ran.stderr}` : ""}`);
    const summary = runSummary(t, node.hook.name, ran);
    void (ran.result === "passed" ? vscode.window.showInformationMessage(summary) : vscode.window.showWarningMessage(summary));
  };
  const remove = async (argument?: unknown) => {
    const node = nodeOf("hook", argument, selected());
    if (!node) return;
    const yes = t("Delete");
    const answer = await vscode.window.showWarningMessage(t("Delete the hook {0} from {1}?", node.hook.name, basename(node.hook.file)), { modal: true }, yes);
    if (answer === yes) await report(model.remove(node.hook), t("Hook {0} deleted.", node.hook.name));
  };
  const addStarter = async (argument?: unknown) => {
    const node = nodeOf("starter", argument, selected());
    const starter = node?.starter ?? (await pickStarter());
    if (!starter) return;
    if (!starter.hook) {
      void vscode.window.showInformationMessage(starter.unavailable ?? t("This gate needs a project command."));
      return;
    }
    const scope = await pickScope();
    if (scope) await report(model.addStarter(starter, scope), t("{0} added.", starter.name));
  };
  const pickStarter = async () => {
    await model.refresh();
    const starters = model.list?.starters ?? [];
    const picked = await vscode.window.showQuickPick(
      starters.map((starter) => ({ label: starter.name, description: starter.installed.length > 0 ? t("added") : starter.hook ? "" : t("unavailable"), detail: starter.description, starter })),
      { placeHolder: t("Add a starter quality gate") },
    );
    return picked?.starter;
  };
  const review = async (draft: { readonly file: string; readonly before: string | null; readonly after: string; readonly hook: { readonly name: string } }): Promise<boolean> => {
    const name = basename(draft.file);
    const left = draft.before === null ? drafts.add(name, "") : vscode.Uri.file(draft.file);
    const right = drafts.add(name, draft.after);
    await vscode.commands.executeCommand("vscode.diff", left, right, t("{0} (with the drafted hook)", name), { preview: true });
    const add = t("Add Hook");
    const answer = await vscode.window.showInformationMessage(t("Add the drafted hook \"{0}\" to {1}?", draft.hook.name, name), add, t("Discard"));
    // Close the diff; the drafted text isn't needed any more.
    for (const group of vscode.window.tabGroups.all) {
      for (const tab of group.tabs) if (tab.input instanceof vscode.TabInputTextDiff && tab.input.modified.toString() === right.toString()) await vscode.window.tabGroups.close(tab);
    }
    drafts.forget(right);
    if (left.scheme === DRAFT_SCHEME) drafts.forget(left);
    return answer === add;
  };
  const fromDescription = async () => {
    const outcome = await createHookFromDescription(
      {
        call: options.call,
        model,
        describe: async () => vscode.window.showInputBox({ title: t("Create a Hook from a Description"), prompt: t("What should happen, and when? For example: run the linter when I save a TypeScript file."), ignoreFocusOut: true }),
        pickScope,
        review,
        session: options.session,
        progress: async (title, work) => vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title }, work),
      },
      t,
    );
    switch (outcome.kind) {
      case "created":
        vscode.window.setStatusBarMessage(t("Hook added to {0}.", basename(outcome.file)), 3000);
        return outcome;
      case "invalid":
        void vscode.window.showWarningMessage(t("The drafted hook didn't match the hook schema, even after a retry: {0}", outcome.issues.join("; ")));
        return outcome;
      case "failed":
        void vscode.window.showWarningMessage(t("The hook wasn't drafted: {0}", outcome.message));
        return outcome;
      case "rejected":
      case "cancelled":
        return outcome;
      default: {
        const _exhaustive: never = outcome;
        return _exhaustive;
      }
    }
  };

  // Hook files edited outside the view (by hand, by the agent, by a connector sync) reload it.
  const watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(options.root, "{.mermaide,.kiro}/hooks/**"));
  let timer: ReturnType<typeof setTimeout> | undefined;
  const reload = () => {
    clearTimeout(timer);
    timer = setTimeout(() => void refresh(), 300);
  };

  const subscriptions: vscode.Disposable[] = [
    view,
    watcher,
    watcher.onDidChange(reload),
    watcher.onDidCreate(reload),
    watcher.onDidDelete(reload),
    view.onDidChangeVisibility((event) => {
      if (event.visible) void model.refresh();
    }),
    vscode.workspace.registerTextDocumentContentProvider(DRAFT_SCHEME, drafts),
    vscode.commands.registerCommand("mermaide.hooks.refresh", () => model.refresh()),
    vscode.commands.registerCommand("mermaide.hooks.openFile", openFile),
    vscode.commands.registerCommand("mermaide.hooks.enable", setEnabled(true)),
    vscode.commands.registerCommand("mermaide.hooks.disable", setEnabled(false)),
    vscode.commands.registerCommand("mermaide.hooks.run", run),
    vscode.commands.registerCommand("mermaide.hooks.delete", remove),
    vscode.commands.registerCommand("mermaide.hooks.addStarter", addStarter),
    vscode.commands.registerCommand("mermaide.hooks.create", () => options.openForm()),
    vscode.commands.registerCommand("mermaide.hooks.createFromDescription", fromDescription),
    { dispose: model.onChange(render) },
    { dispose: () => clearTimeout(timer) },
  ];
  render();
  return { disposable: vscode.Disposable.from(...subscriptions), refresh };
}
