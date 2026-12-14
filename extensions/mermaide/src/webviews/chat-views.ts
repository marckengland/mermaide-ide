// The chat surfaces (R1.5): a webview view in the secondary sidebar, and the same chat docked
// as an editor tab. Both mirror the one ChatStore through ChatSync, so a turn streams into
// both, and picking a session in one shows it in the other.
import { FocusLayout } from "./focus-layout.ts";
import { artifactNavigation } from "./artifact-navigation.ts";
import type { ArtifactContent, SessionId } from "@mermaide/protocol";
import type { WebviewCallError } from "@mermaide/protocol";
type CallResult<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: WebviewCallError };
import * as vscode from "vscode";
import type { WebviewGrant, WebviewPort, WebviewRelay } from "../bridge/relay.ts";
import { CHAT_ROUTES } from "../chat/routes.ts";
import type { ChatSync } from "../chat/sync.ts";
import { loadWebview, webviewOptions } from "./panels.ts";

export const CHAT_VIEW = "mermaide.chat";
export const CHAT_EDITOR = "mermaide.chat.editor";

export class ChatViews implements vscode.WebviewViewProvider, vscode.WebviewPanelSerializer {
  readonly #extensionUri: vscode.Uri;
  readonly #enrich: ((route:import("@mermaide/protocol").RouteId,value:unknown)=>Promise<unknown>)|undefined;
  readonly #relay: () => WebviewRelay;
  readonly #sync: ChatSync;
  #editor: vscode.WebviewPanel | undefined;
  readonly #focus: FocusLayout;
  readonly #readArtifact: (params: { id: SessionId; artifact: string }) => Promise<CallResult<unknown>>;
  #artifactGeneration = 0;
  #classicEditor: vscode.TextEditor | undefined;
  readonly #previews = new Set<vscode.WebviewPanel>();

  /** `relay`: the bridge's relay, or one that only reports the Core's state when there's no Core to run. */
  constructor(options: { readonly enrich?: (route:import("@mermaide/protocol").RouteId,value:unknown)=>Promise<unknown>; readonly extensionUri: vscode.Uri; readonly relay: () => WebviewRelay; readonly sync: ChatSync; readonly readArtifact: (params: { id: SessionId; artifact: string }) => Promise<CallResult<unknown>> }) {
    this.#extensionUri = options.extensionUri;
    this.#enrich = options.enrich;
    this.#relay = options.relay;
    this.#sync = options.sync;
    this.#focus = new FocusLayout({
      reveal: async () => { this.#classicEditor = vscode.window.activeTextEditor; await vscode.commands.executeCommand("_mermaide.focus.capture"); this.openInEditor(true); },
      layout: async active => { await vscode.commands.executeCommand("_mermaide.focus.layout", active); },
      changed: async active => {
        if (!active && this.#classicEditor && !this.#classicEditor.document.isClosed) {
          await vscode.window.showTextDocument(this.#classicEditor.document, { viewColumn: this.#classicEditor.viewColumn ?? vscode.ViewColumn.Active, preserveFocus: false });
        }
        await this.#editor?.webview.postMessage({ type: "focus.layout", active });
        await vscode.commands.executeCommand("setContext", "mermaide.focus.active", active);
      },
    });
    this.#readArtifact = options.readArtifact;
  }

  register(): vscode.Disposable {
    void vscode.commands.executeCommand("setContext", "mermaide.focus.available", true);
    // Recover a persisted native snapshot after a reload before accepting a new transition.
    void vscode.commands.executeCommand("_mermaide.focus.layout", false).then(undefined, () => {});
    return vscode.Disposable.from(
      vscode.window.registerWebviewViewProvider(CHAT_VIEW, this, { webviewOptions: { retainContextWhenHidden: true } }),
      vscode.window.registerWebviewPanelSerializer(CHAT_EDITOR, this),
      vscode.commands.registerCommand("mermaide.chat.openInEditor", () => this.openInEditor()),
      vscode.commands.registerCommand("mermaide.focus.toggle", () => this.#focus.toggle().catch(error => vscode.window.showErrorMessage(vscode.l10n.t("Focus layout could not be changed: {0}", String(error))))),
    );
  }

  resolveWebviewView(view: vscode.WebviewView): void {
    view.webview.options = webviewOptions(this.#extensionUri);
    const disposables = this.#connect(view.webview, () => view.visible, "sidebar");
    const visibility = view.onDidChangeVisibility(() => this.#sync.visibilityChanged());
    view.onDidDispose(() => {
      visibility.dispose();
      disposables();
    });
  }

  /** Dock the chat as an editor tab, or reveal the one that's open. */
  openInEditor(focus = false): void {
    if (this.#editor) {
      this.#editor.reveal();
      return;
    }
    const panel = vscode.window.createWebviewPanel(CHAT_EDITOR, vscode.l10n.t("Mermaide Chat"), focus ? vscode.ViewColumn.Active : vscode.ViewColumn.Beside, { ...webviewOptions(this.#extensionUri), retainContextWhenHidden: true });
    this.#adopt(panel);
  }

  /** Bring the editor tab back after a window reload. */
  async deserializeWebviewPanel(panel: vscode.WebviewPanel): Promise<void> {
    panel.webview.options = webviewOptions(this.#extensionUri);
    this.#adopt(panel);
  }

  #adopt(panel: vscode.WebviewPanel): void {
    this.#editor?.dispose();
    this.#editor = panel;
    panel.iconPath = new vscode.ThemeIcon("comment-discussion");
    const disconnect = this.#connect(panel.webview, () => panel.visible, "editor");
    const state = panel.onDidChangeViewState(() => this.#sync.visibilityChanged());
    panel.onDidDispose(() => {
      state.dispose();
      disconnect();
      if (this.#editor === panel) { this.#editor = undefined; void this.#focus.close(); }
    });
  }

  /** Load the chat bundle and attach it to the relay and the chat store. Returns the function that detaches it. */
  #connect(webview: vscode.Webview, visible: () => boolean, placement: "sidebar" | "editor"): () => void {
    let live = true;
    const artifacts = artifactNavigation(this.#readArtifact, async value => this.#preview(value), { alive: () => live, generation: () => this.#artifactGeneration });
    loadWebview(webview, this.#extensionUri, { entry: "chat", title: placement === "sidebar" ? vscode.l10n.t("Chat") : vscode.l10n.t("Mermaide Chat") }, placement);
    const port: WebviewPort = webview;
    const grant: WebviewGrant = { routes: CHAT_ROUTES, chat: this.#sync,...(this.#enrich?{enrich:this.#enrich}:{}) };
    const relay = this.#relay();
    const detachRelay = relay.attach(port, grant);
    const detachSync = this.#sync.attach(port, { visible });
    const listener = webview.onDidReceiveMessage((message: unknown) => {
      if (artifacts(port, message)) return;
      relay.receive(port, message);
      if (placement === "editor" && typeof message === "object" && message !== null && "type" in message && message.type === "chat.sync") void webview.postMessage({ type: "focus.layout", active: this.#focus.active });
    });
    return () => {
      live = false;
      listener.dispose();
      detachSync();
      detachRelay();
    };
  }

  #preview(value: ArtifactContent): void {
    const panel = vscode.window.createWebviewPanel("mermaide.artifact", value.artifact.title, vscode.ViewColumn.Beside, webviewOptions(this.#extensionUri));
    this.#previews.add(panel); panel.onDidDispose(() => this.#previews.delete(panel));
    loadWebview(panel.webview, this.#extensionUri, { entry: "chat", title: value.artifact.title, initial: value }, "artifact");
  }

  dispose(): void {
    this.invalidateArtifacts();
    void this.#focus.close();
    for (const panel of this.#previews) panel.dispose();
    this.#editor?.dispose();
  }

  invalidateArtifacts(): void { this.#artifactGeneration++; }
}
