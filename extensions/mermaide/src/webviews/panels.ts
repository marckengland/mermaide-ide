import {MEMORY_ROUTES} from "../memory/routes.ts";
import { randomBytes } from "node:crypto";
import type { RouteId } from "@mermaide/protocol";
import * as vscode from "vscode";
import type { CoreBridge } from "../bridge/bridge.ts";
import type { WebviewGrant } from "../bridge/relay.ts";
import { PRIVACY_GRANT } from "../privacy/routes.ts";
import { panelHtml } from "./html.ts";

/** One webview surface: its bundle, title, and what it may do through the host. */
export interface PanelSpec {
  readonly entry: "usage" | "settings" | "chat" | "connectors" | "hooks" | "privacy" | "spec-map" | "skills" | "decisions" | "storage" | "board" | "reviews" | "memory" | "marketplace";
  readonly viewType: string;
  readonly title: string;
  readonly grant: WebviewGrant;
  readonly onMessage?: (webview: vscode.Webview, message: unknown) => boolean;
  readonly initial?: unknown;
}

const routes = (...ids: RouteId[]): ReadonlySet<RouteId> => new Set(ids);

/** The Usage panel reads rollups and exports CSV; it can't touch keys or roles. */
export const STORAGE_PANEL: PanelSpec = { entry: "storage", viewType: "mermaide.storage", title: vscode.l10n.t("Mermaide Storage"), grant: { routes: routes("getStorage", "putRetention"), storage: true } };

export const MEMORY_PANEL:PanelSpec={entry:"memory",viewType:"mermaide.memory",title:vscode.l10n.t("Mermaide Memory"),grant:{routes:MEMORY_ROUTES}};

export const DECISIONS_PANEL: PanelSpec = {
  entry: "decisions", viewType: "mermaide.decisions", title: vscode.l10n.t("Mermaide Decisions"),
  grant: { routes: routes("getDecisionSettings", "putDecisionSettings", "getDecisions", "getDecisionMetrics", "postDecisionFeedback") },
};

export const USAGE_PANEL: PanelSpec = {
  entry: "usage",
  viewType: "mermaide.usage",
  title: vscode.l10n.t("Mermaide Usage"),
  grant: { routes: routes("getUsage", "getCacheHealth", "exportUsage", "getBudgets", "putBudget", "listSessions", "listSpecs", "getBillingConfiguration", "putBillingConfiguration", "getBillingAccounts", "refreshBillingBalance", "previewBillingImport", "confirmBillingImport", "listBillingImports", "exportOtlpMetrics"), billing: true, saveFiles: true },
};

/** Provider settings manage keys (write-only: values are never read back) and roles. */
export const SETTINGS_PANEL: PanelSpec = {
  entry: "settings",
  viewType: "mermaide.settings",
  title: vscode.l10n.t("Mermaide Models and Providers"),
  grant: { routes: routes("listProviders", "checkProvider", "putSecret", "deleteSecret", "listPresets", "getRoles", "putRoles") },
};

/** Config connectors (R32.2, R32.3): modes, Import once, and two-way sync conflicts. The Core does every write. */
export const CONNECTORS_PANEL: PanelSpec = {
  entry: "connectors",
  viewType: "mermaide.connectors",
  title: vscode.l10n.t("Mermaide Config Connectors"),
  grant: { routes: routes("listConnectors", "putConnectorMode", "importConnector", "listConnectorConflicts", "resolveConnectorConflict") },
};

/** The guided hook form (R5.7): lists hooks for editing and saves through the Core, which checks the schema and writes the file. */
export const HOOKS_PANEL: PanelSpec = {
  entry: "hooks",
  viewType: "mermaide.hooks.form",
  title: vscode.l10n.t("Mermaide Hooks"),
  grant: { routes: routes("listHooks", "changeHooks") },
};

/** The Privacy page (R24.2, R24.3): see PRIVACY_GRANT. */
export const PRIVACY_PANEL: PanelSpec = {
  entry: "privacy",
  viewType: "mermaide.privacy",
  title: vscode.l10n.t("Mermaide Privacy"),
  grant: PRIVACY_GRANT,
};

/** Only the built webview bundles can be loaded; the rest of the extension and the disk can't. */
export function webviewOptions(extensionUri: vscode.Uri): vscode.WebviewOptions & vscode.WebviewPanelOptions {
  return { enableScripts: true, localResourceRoots: [vscode.Uri.joinPath(extensionUri, "dist", "webview")], enableCommandUris: false };
}
/** Load a surface's bundle into a webview, with the display language's l10n bundle. */
export function loadWebview(webview: vscode.Webview, extensionUri: vscode.Uri, spec: Pick<PanelSpec, "entry" | "title" | "initial">, surface?: string): void {
  const root = vscode.Uri.joinPath(extensionUri, "dist", "webview");
  webview.html = panelHtml({
    cspSource: webview.cspSource,
    scriptUri: webview.asWebviewUri(vscode.Uri.joinPath(root, `${spec.entry}.js`)).toString(),
    styleUri: webview.asWebviewUri(vscode.Uri.joinPath(root, `${spec.entry}.css`)).toString(),
    nonce: randomBytes(18).toString("base64url"),
    title: spec.title,
    ...(spec.initial === undefined ? {} : { initial: spec.initial }),
    language: vscode.env.language,
    l10n: vscode.l10n.bundle,
    // Chat loads Shiki grammars and Mermaid on demand, as chunks next to its bundle, and
    // Mermaid needs inline styles (see panelHtml).
    chunks: spec.entry === "chat",
    inlineStyles: spec.entry === "chat",
    ...(surface ? { surface } : {}),
  });
}
/** Opens each panel once and reveals it after that; every panel talks to the Core only through the relay. */
export class PanelHost {
  readonly #open = new Map<string, vscode.WebviewPanel>();
  readonly #extensionUri: vscode.Uri;
  readonly #bridge: () => CoreBridge | undefined;

  constructor(extensionUri: vscode.Uri, bridge: () => CoreBridge | undefined) {
    this.#extensionUri = extensionUri;
    this.#bridge = bridge;
  }

  show(spec: PanelSpec): void {
    const existing = this.#open.get(spec.viewType);
    if (existing) {
      if (spec.entry === "spec-map" || spec.entry === "skills" && spec.initial !== undefined) loadWebview(existing.webview, this.#extensionUri, spec);
      existing.reveal();
      return;
    }
    const panel = vscode.window.createWebviewPanel(spec.viewType, spec.title, vscode.ViewColumn.Active, webviewOptions(this.#extensionUri));
    const { webview } = panel;
    loadWebview(webview, this.#extensionUri, spec);
    const relay = this.#bridge()?.relay;
    const detach = relay?.attach(webview, spec.grant);
    const listener = webview.onDidReceiveMessage((message: unknown) => { if (!spec.onMessage?.(webview, message)) relay?.receive(webview, message); });
    this.#open.set(spec.viewType, panel);
    panel.onDidDispose(() => {
      detach?.();
      listener.dispose();
      this.#open.delete(spec.viewType);
    });
  }

  dispose(): void {
    for (const panel of this.#open.values()) panel.dispose();
  }
}
