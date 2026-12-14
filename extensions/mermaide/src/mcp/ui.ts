// The MCP view (R6.3, task 4.7): a tree of the Core's MCP servers by scope with their status
// (connected, failed with its error, needs sign-in, disabled), tool count, and sandbox flag, their
// tools as children, and the entries that can't be used; and the commands behind it: enable,
// disable, reconnect, sign in (opens the browser), and open the config file. Every action is in
// the item's context menu and the command palette, so it all works from the keyboard.
// On top, the schema token meter (R6.5): the total schema tokens per request against
// `mermaide.mcp.schemaTokenThreshold`, with a "Disable …?" suggestion per unused server; and "Add
// Starter Server" (R6.6) adds a starter pack entry to the workspace's or the user's settings/mcp.json.
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { ConfigScope } from "@mermaide/protocol";
import * as vscode from "vscode";
import type { CallResult } from "../chat/store.ts";
import { describeNode, scopeLabel, serverActions, type McpModel, type McpNode } from "./model.ts";

export const MCP_VIEW = "mermaide.mcp";

type T = (message: string, ...args: (string | number)[]) => string;

class McpTree implements vscode.TreeDataProvider<McpNode> {
  readonly #model: McpModel;
  readonly #t: T;
  readonly #changed = new vscode.EventEmitter<McpNode | undefined>();
  readonly onDidChangeTreeData = this.#changed.event;

  constructor(model: McpModel, t: T) {
    this.#model = model;
    this.#t = t;
  }

  refresh(): void {
    this.#changed.fire(undefined);
  }

  getChildren(node?: McpNode): McpNode[] {
    return node ? this.#model.children(node) : this.#model.roots();
  }

  getTreeItem(node: McpNode): vscode.TreeItem {
    const view = describeNode(this.#t, node);
    const expanded = node.kind === "scope" || node.kind === "problems" || node.kind === "meter";
    const item = new vscode.TreeItem(view.label, view.collapsible ? (expanded ? vscode.TreeItemCollapsibleState.Expanded : vscode.TreeItemCollapsibleState.Collapsed) : vscode.TreeItemCollapsibleState.None);
    item.id = view.id;
    item.description = view.description;
    item.tooltip = view.tooltip;
    item.iconPath = new vscode.ThemeIcon(view.icon);
    item.contextValue = view.contextValue;
    item.accessibilityInformation = { label: view.accessibilityLabel };
    if (node.kind === "problem") item.command = { command: "vscode.open", title: this.#t("Open File"), arguments: [vscode.Uri.file(node.problem.source.path)] };
    return item;
  }
}

export interface McpUiOptions {
  readonly model: McpModel;
  readonly t: T;
  readonly log: (line: string) => void;
  /** The workspace folder, for its `.mermaide/settings/mcp.json`. */
  readonly root: string;
}

/** Command arguments from the tree: a node (a server, or a suggestion naming one). From the palette: nothing, so the selection is used. */
const serverOf = (argument: unknown, selection: readonly McpNode[], model: McpModel): Extract<McpNode, { kind: "server" }> | undefined => {
  for (const candidate of [argument, ...selection]) {
    if (typeof candidate !== "object" || candidate === null || !("kind" in candidate)) continue;
    if (candidate.kind === "server" && "server" in candidate) return candidate as Extract<McpNode, { kind: "server" }>;
    if (candidate.kind === "suggestion" && "suggestion" in candidate) {
      const server = model.server((candidate as Extract<McpNode, { kind: "suggestion" }>).suggestion.name);
      if (server) return { kind: "server", server };
    }
  }
  return undefined;
};

/** The settings/mcp.json of a scope. */
const configFile = (root: string, scope: ConfigScope) => (scope === "workspace" ? join(root, ".mermaide", "settings", "mcp.json") : join(homedir(), ".mermaide", "settings", "mcp.json"));

export function registerMcp(options: McpUiOptions): vscode.Disposable {
  const { model, t, log } = options;
  const tree = new McpTree(model, t);
  const view = vscode.window.createTreeView(MCP_VIEW, { treeDataProvider: tree, showCollapseAll: true });
  const render = () => {
    tree.refresh();
    const list = model.list;
    const attention = list?.servers.filter((server) => server.state.kind === "failed" || server.state.kind === "needs_auth").length ?? 0;
    view.badge = attention > 0 ? { value: attention, tooltip: attention === 1 ? t("1 MCP server needs attention") : t("{0} MCP servers need attention", attention) } : undefined;
    view.message = model.error ? t("MCP servers aren't available: {0}", model.error) : list && list.servers.length === 0 && list.problems.length === 0 ? t("No MCP servers yet. Add one to settings/mcp.json.") : "";
  };
  const report = async (work: Thenable<CallResult>, done: string): Promise<void> => {
    const result = await work;
    if (!result.ok) {
      log(`[mcp] ${result.error.message}`);
      void vscode.window.showWarningMessage(result.error.message);
    } else vscode.window.setStatusBarMessage(done, 3000);
  };
  // From the palette, with nothing selected: pick a server the action applies to.
  const pick = async (argument: unknown, applies: (actions: ReturnType<typeof serverActions>) => boolean) => {
    const node = serverOf(argument, view.selection, model);
    if (node) return node.server;
    const servers = (model.list?.servers ?? []).filter((server) => applies(serverActions(server)));
    if (servers.length === 0) {
      void vscode.window.showInformationMessage(t("No MCP server this applies to."));
      return undefined;
    }
    const picked = await vscode.window.showQuickPick(
      servers.map((server) => ({ label: server.name, description: describeNode(t, { kind: "server", server }).description, server })),
      { placeHolder: t("Choose an MCP server") },
    );
    return picked?.server;
  };

  const setEnabled = (enabled: boolean) => async (argument?: unknown) => {
    const server = await pick(argument, (actions) => (enabled ? actions.enable : actions.disable));
    if (!server) return;
    const work = vscode.window.withProgress({ location: { viewId: MCP_VIEW }, title: enabled ? t("Enabling {0}…", server.name) : t("Disabling {0}…", server.name) }, () => model.setEnabled(server, enabled));
    await report(work, enabled ? t("MCP server {0} enabled.", server.name) : t("MCP server {0} disabled.", server.name));
  };
  const reconnect = async (argument?: unknown) => {
    const server = await pick(argument, (actions) => actions.reconnect);
    if (!server) return;
    await report(vscode.window.withProgress({ location: { viewId: MCP_VIEW }, title: t("Reconnecting {0}…", server.name) }, () => model.reconnect(server)), t("MCP server {0} reconnected.", server.name));
  };
  const signIn = async (argument?: unknown) => {
    const server = await pick(argument, (actions) => actions.signIn);
    if (!server) return;
    const result = await vscode.window.withProgress({ location: { viewId: MCP_VIEW }, title: t("Starting the sign-in to {0}…", server.name) }, () => model.signIn(server));
    if (!result.ok) {
      log(`[mcp] ${result.error.message}`);
      void vscode.window.showWarningMessage(result.error.message);
      return;
    }
    const url = result.value.authorizationUrl;
    if (url === null) {
      vscode.window.setStatusBarMessage(t("MCP server {0} is connected.", server.name), 3000);
      return;
    }
    // Only a web address goes to the browser.
    const target = vscode.Uri.parse(url, true);
    if (target.scheme !== "https" && target.scheme !== "http") {
      void vscode.window.showWarningMessage(t("The sign-in address for {0} isn't a web address.", server.name));
      return;
    }
    const opened = await vscode.env.openExternal(target);
    if (opened) void vscode.window.showInformationMessage(t("Finish signing in to {0} in the browser. The view updates when it's done.", server.name));
  };
  const openConfig = async (argument?: unknown) => {
    const node = serverOf(argument, view.selection, model);
    if (node) {
      const line = Math.max(0, (node.server.source.line ?? 1) - 1);
      await vscode.window.showTextDocument(vscode.Uri.file(node.server.source.path), { selection: new vscode.Range(line, 0, line, 0), preview: true });
      return;
    }
    const picked = await vscode.window.showQuickPick(
      (["workspace", "user"] as const).map((scope) => ({ label: scopeLabel(t, scope), description: configFile(options.root, scope), scope })),
      { placeHolder: t("Open which settings/mcp.json?") },
    );
    if (!picked) return;
    const file = configFile(options.root, picked.scope);
    if (!existsSync(file)) {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, `${JSON.stringify({ mcpServers: {} }, null, 2)}\n`, { flag: "wx" });
    }
    await vscode.window.showTextDocument(vscode.Uri.file(file), { preview: true });
  };

  // Add a starter pack entry (R6.6): pick one, pick the scope, and the Core writes settings/mcp.json.
  const addStarter = async () => {
    const starters = await model.starters();
    if (!starters.ok) {
      log(`[mcp] ${starters.error.message}`);
      void vscode.window.showWarningMessage(starters.error.message);
      return;
    }
    const picked = await vscode.window.showQuickPick(
      starters.value.map((starter) => ({
        label: starter.name,
        description: [starter.category === "add-on" ? t("optional add-on") : undefined, starter.keys.length > 0 ? t("needs {0}", starter.keys.join(", ")) : t("no key needed"), starter.installed.length > 0 ? t("added: {0}", starter.installed.map((scope) => scopeLabel(t, scope)).join(", ")) : undefined].filter((part): part is string => part !== undefined).join(" · "),
        detail: `${starter.description} (${starter.license}, ${starter.source})`,
        starter,
      })),
      { placeHolder: t("Add which starter MCP server?"), matchOnDescription: true, matchOnDetail: true },
    );
    if (!picked) return;
    const { starter } = picked;
    const scope = await vscode.window.showQuickPick(
      (["workspace", "user"] as const).map((candidate) => ({ label: scopeLabel(t, candidate), description: starter.installed.includes(candidate) ? t("already added") : configFile(options.root, candidate), scope: candidate })),
      { placeHolder: t("Add {0} to which settings/mcp.json?", starter.name) },
    );
    if (!scope) return;
    const result = await vscode.window.withProgress({ location: { viewId: MCP_VIEW }, title: t("Adding {0}…", starter.name) }, () => model.installStarter({ id: starter.id, scope: scope.scope }));
    if (!result.ok) {
      log(`[mcp] ${result.error.message}`);
      void vscode.window.showWarningMessage(result.error.message);
      return;
    }
    const message =
      starter.keys.length > 0
        ? t("Added {0} to {1}. It reads {2} from the keychain or the environment; set it, then reconnect the server.", starter.name, result.value.path, starter.keys.join(", "))
        : t("Added {0} to {1}.", starter.name, result.value.path);
    const open = t("Open Config");
    const choice = await vscode.window.showInformationMessage(message, open);
    if (choice === open) await vscode.window.showTextDocument(vscode.Uri.file(result.value.path), { preview: true });
  };

  const subscriptions: vscode.Disposable[] = [
    view,
    view.onDidChangeVisibility((event) => {
      if (event.visible) void model.refresh();
    }),
    vscode.commands.registerCommand("mermaide.mcp.refresh", () => model.refresh()),
    vscode.commands.registerCommand("mermaide.mcp.enable", setEnabled(true)),
    vscode.commands.registerCommand("mermaide.mcp.disable", setEnabled(false)),
    vscode.commands.registerCommand("mermaide.mcp.reconnect", reconnect),
    vscode.commands.registerCommand("mermaide.mcp.signIn", signIn),
    vscode.commands.registerCommand("mermaide.mcp.openConfig", openConfig),
    vscode.commands.registerCommand("mermaide.mcp.addStarter", addStarter),
    vscode.workspace.onDidChangeConfiguration((event) => {
      if (event.affectsConfiguration("mermaide.mcp.schemaTokenThreshold")) void model.refresh();
    }),
    { dispose: model.onChange(render) },
  ];
  render();
  return vscode.Disposable.from(...subscriptions);
}
