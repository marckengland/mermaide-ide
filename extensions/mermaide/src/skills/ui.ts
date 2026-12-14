import * as vscode from "vscode";
import type { EventEnvelope, RouteId } from "@mermaide/protocol";
import type { CoreCall } from "../chat/store.ts";
import type { PanelHost, PanelSpec } from "../webviews/panels.ts";
import type { SkillsInitial } from "../../webview/skills/model.ts";
import { describeSkillNode, SkillsModel, type SkillNode } from "./model.ts";

type T = (message: string, ...args: (string | number)[]) => string;
export const SKILLS_VIEW = "mermaide.skills";
export function skillsPanel(initial?: SkillsInitial): PanelSpec {
  return { entry: "skills", viewType: "mermaide.skills.review", title: vscode.l10n.t("Mermaide Skills and Agent Config"), grant: { routes: new Set<RouteId>(["listSkills", "prepareSkillUpdate", "getSkillUpdatePlan", "applySkillUpdate"]) }, ...(initial ? { initial } : {}) };
}
export function registerSkills(options: { readonly call: CoreCall; readonly panels: Pick<PanelHost, "show">; readonly t?: T }) {
  const t: T = options.t ?? ((message, ...args) => vscode.l10n.t(message, ...args));
  const model = new SkillsModel({ call: options.call });
  const changed = new vscode.EventEmitter<SkillNode | undefined>();
  const tree: vscode.TreeDataProvider<SkillNode> = {
    onDidChangeTreeData: changed.event,
    getChildren: (node) => node ? model.children(node) : model.roots(),
    getTreeItem: (node) => {
      const view = describeSkillNode(node, model.inventory, t);
      const item = new vscode.TreeItem(view.label, view.collapsible ? vscode.TreeItemCollapsibleState.Expanded : vscode.TreeItemCollapsibleState.None);
      item.id = view.id; item.description = view.description; item.tooltip = view.tooltip; item.iconPath = new vscode.ThemeIcon(view.icon); item.contextValue = `mermaide.skills.${node.kind}`; item.accessibilityInformation = { label: `${view.label}. ${view.description}. ${view.tooltip}` };
      if (node.kind === "pearl") item.command = { command: "mermaide.pearls.open", title: t("Review Pearl"), arguments: [{ kind: "pearl", key: node.key }] };
      if (node.kind === "skill") item.command = { command: "mermaide.skills.open", title: t("Review skill"), arguments: [{ key: node.key }] };
      if (node.kind === "review") item.command = { command: "mermaide.skills.reviewConfig", title: t("Review Agent Config") };
      if (node.kind === "suggestion") { const suggestion = model.inventory?.suggestions.find((entry) => entry.id === node.id); if (suggestion) item.command = { command: "mermaide.skills.open", title: t("Preview suggested skill"), arguments: [{ source: suggestion.source }] }; }
      return item;
    },
  };
  const view = vscode.window.createTreeView(SKILLS_VIEW, { treeDataProvider: tree, showCollapseAll: true });
  const refresh = () => { if (view.visible) return model.refresh(); };
  const stop = model.onChange(() => { view.message = model.error ?? (model.inventory?.skills.length === 0 ? t("No skills found. Open the review panel to prepare an install.") : ""); changed.fire(undefined); });
  const open = (initial?: SkillsInitial) => options.panels.show(skillsPanel(initial));
  const disposable = vscode.Disposable.from(view, changed, { dispose: stop }, { dispose: () => model.dispose() },
    view.onDidChangeVisibility((event) => { if (event.visible) void model.refresh(); }),
    vscode.commands.registerCommand("mermaide.skills.open", (initial?: SkillsInitial) => open(initial)),
    vscode.commands.registerCommand("mermaide.pearls.open", (initial?: SkillsInitial) => open({ ...initial, kind: "pearl" })),
    vscode.commands.registerCommand("mermaide.pearls.installFolder", async () => { const picked = await vscode.window.showOpenDialog({ canSelectFiles: false, canSelectFolders: true, canSelectMany: false, openLabel: t("Prepare Pearl install") }); const folder = picked?.[0]; if (folder?.scheme === "file") open({ kind: "pearl", source: { kind: "folder", location: folder.fsPath } }); }),
    vscode.commands.registerCommand("mermaide.skills.refresh", () => model.refresh()),
    vscode.commands.registerCommand("mermaide.skills.reviewConfig", () => open({ section: "reviews" })),
    vscode.commands.registerCommand("mermaide.skills.installFolder", async () => { const picked = await vscode.window.showOpenDialog({ canSelectFiles: false, canSelectFolders: true, canSelectMany: false, openLabel: t("Prepare skill install") }); const folder = picked?.[0]; if (folder?.scheme === "file") open({ source: { kind: "folder", location: folder.fsPath } }); }),
  );
  return { disposable, refresh, handle: (event: EventEnvelope) => { if (view.visible) model.handle(event); } };
}
