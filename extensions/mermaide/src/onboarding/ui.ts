import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import * as vscode from "vscode";
import type { CoreCall } from "../chat/store.ts";
import { FirstRunOnboarding, type SetupChoice } from "./flow.ts";
import { applyEditorImport, detectEditors, prepareEditorImport } from "./import.ts";
import { editorPaths, type EditorInstall } from "./paths.ts";
import { checkExtension } from "./registry.ts";

export function registerOnboarding(context: vscode.ExtensionContext, call: CoreCall, options: { readonly candidates?: readonly EditorInstall[] } = {}) {
  const t = (message: string, ...args: (string | number)[]) => vscode.l10n.t(message, ...args);
  const customGallery = () => ["serviceUrl", "itemUrl", "latestUrlTemplate", "controlUrl"].some((key) => vscode.workspace.getConfiguration("mermaide").get<string>(`gallery.${key}`)) || Object.entries(process.env).some(([key, value]) => key.startsWith("VSCODE_GALLERY_") && Boolean(value));
  const customGalleryAtStartup = customGallery();
  const unavailableReason = (reason: string | undefined) => reason === "platform_variants_require_review" ? t("Requires manual review: platform-specific artifacts or incomplete platform metadata can select an unchecked extension package.") : reason === "dependencies_require_review" ? t("Requires manual review: this extension installs dependencies or extension pack members.") : reason === "invalid_dependency_metadata" ? t("Requires manual review: dependency metadata is incomplete or ambiguous.") : reason === "policy_blocked" ? t("Blocked by the current network or gallery policy.") : t("Unavailable or publisher namespace is unverified.");
  const choose = async (_step: string, title: string, choices: readonly SetupChoice[]): Promise<string | undefined> => {
    const selected = await vscode.window.showQuickPick(choices.map((entry) => ({ ...entry })), { title, ignoreFocusOut: true, matchOnDescription: true });
    return selected?.id;
  };
  const notify = async (message: string) => { await vscode.window.showInformationMessage(message); };
  const previews = new Map<string, string>();
  const provider = vscode.workspace.registerTextDocumentContentProvider("mermaide-onboarding", { provideTextDocumentContent: (uri) => previews.get(uri.toString()) ?? "" });
  const preview = async (value: unknown) => {
    const uri = vscode.Uri.parse(`mermaide-onboarding:import-${randomUUID()}.json`);
    previews.set(uri.toString(), JSON.stringify(value, null, 2));
    const document = await vscode.workspace.openTextDocument(uri);
    await vscode.window.showTextDocument(document, { preview: true, preserveFocus: true });
  };
  const registryMetadata = async (url: string): Promise<unknown> => {
    const address = new URL(url), parts = address.pathname.split("/").filter(Boolean);
    if (address.origin !== "https://open-vsx.org" || address.search || address.hash || parts[0] !== "api" || parts.length < 2 || parts.length > 3) throw new Error("Unsupported registry metadata operation.");
    const result = await call("getOpenVsxMetadata", { params: { namespace: parts[1]! }, ...(parts[2] ? { query: { extension: parts[2] } } : {}) });
    if (!result.ok) throw new Error("Registry metadata is unavailable.");
    return result.value;
  };
  const extensions = async (ids: readonly string[]): Promise<void> => {
    if (!ids.length) return;
    const allowed = () => !vscode.workspace.getConfiguration("mermaide").get<boolean>("network.localOnly") && !customGalleryAtStartup && !customGallery();
    if (!allowed()) {
      await preview({ unavailableExtensions: ids, reason: t("Extension import requires the default Open VSX gallery and local-only mode to be off. Install extensions separately after reviewing your gallery policy.") });
      return;
    }
    const answer = await choose("extensions", t("Check {0} detected extensions on Open VSX? This contacts open-vsx.org.", ids.length), [{ id: "check", label: t("Check Open VSX availability") }, { id: "skip", label: t("Skip extension installation") }]);
    if (answer !== "check") return;
    const checked = [];
    for (const id of ids.slice(0, 200)) checked.push(await checkExtension(id, registryMetadata, allowed));
    const missing = [...checked.filter((entry) => !entry.available).map((entry) => entry.id), ...ids.slice(200)];
    const available = checked.filter((entry) => entry.available);
    await preview({ availableExtensions: available.map(({ id, version }) => ({ id, version })), unavailableOrUnverifiedExtensions: missing, unavailableExtensionDetails: checked.filter((entry) => !entry.available).map(({ id, reason }) => ({ id, reason: unavailableReason(reason) })) });
    if (!available.length) { await notify(t("No detected extensions can be installed automatically. The preview lists unavailable entries and dependencies or extension packs that need manual review.")); return; }
    const selected = await vscode.window.showQuickPick(available.map((entry) => ({ label: entry.id, ...(entry.version ? { description: entry.version } : {}), entry, picked: false })), { title: t("Select extensions to install from verified Open VSX namespaces"), canPickMany: true, ignoreFocusOut: true });
    if (!selected?.length) return;
    const confirmed = await choose("installExtensions", t("Install {0} selected extensions? Extensions can execute code in the IDE.", selected.length), [{ id: "install", label: t("Install selected extensions") }, { id: "skip", label: t("Skip extension installation") }]);
    if (confirmed !== "install") return;
    const failed: string[] = [];
    const failedDetails: { id: string; reason: string }[] = [];
    for (const { entry } of selected) {
      // Recheck admission at apply time, and pin the checked version in the native installer.
      const current = await checkExtension(entry.id, registryMetadata, allowed);
      if (!current.available || current.version !== entry.version || !allowed()) { failed.push(entry.id); failedDetails.push({ id: entry.id, reason: !allowed() ? unavailableReason("policy_blocked") : !current.available ? unavailableReason(current.reason) : t("The extension version changed. Review it again.") }); continue; }
      try { await vscode.commands.executeCommand("workbench.extensions.installExtension", `${entry.id}@${entry.version}`); }
      catch { failed.push(entry.id); failedDetails.push({ id: entry.id, reason: t("The native extension installer failed.") }); }
    }
    await preview({ installedExtensions: selected.filter(({ entry }) => !failed.includes(entry.id)).map(({ entry }) => entry.id), unavailableOrUnverifiedExtensions: missing, failedExtensions: failed, failedExtensionDetails: failedDetails });
  };
  const importEditor = async (): Promise<boolean> => {
    const candidates = options.candidates ?? editorPaths({ platform: process.platform, home: homedir(), ...(process.env.APPDATA ? { appData: process.env.APPDATA } : {}), ...(process.env.XDG_CONFIG_HOME ? { xdgConfigHome: process.env.XDG_CONFIG_HOME } : {}) });
    const detected = await detectEditors(candidates);
    const selected = await choose("import", t("1 of 5: Import an editor profile"), [...detected.map((entry) => ({ id: entry.id, label: entry.label, description: entry.user })), { id: "skip", label: t("Start with current Mermaide settings") }]);
    if (selected === undefined) return false;
    if (selected === "skip") return true;
    const source = detected.find((entry) => entry.id === selected);
    if (!source) return false;
    // globalStorageUri belongs to the active local profile, including named profiles.
    const target = dirname(dirname(context.globalStorageUri.fsPath));
    const dirty = () => vscode.workspace.textDocuments.some((document) => document.isDirty && document.uri.scheme === "file" && [join(target, "settings.json"), join(target, "keybindings.json")].includes(document.uri.fsPath));
    if (dirty()) { await notify(t("Save or revert unsaved Mermaide settings and keybindings, then preview the import again.")); return false; }
    const prepared = await prepareEditorImport(source, target);
    await preview({ source: source.label, settingsToAdd: prepared.settings, keybindingsToAdd: prepared.keybindings, detectedExtensionIds: prepared.extensions, skippedSettingsOrEntries: prepared.skipped, policy: t("Existing settings and shortcuts are preserved. Only supported editor preferences and shortcuts are imported. Credentials and executable configuration are excluded.") });
    const confirmed = await choose("applyImport", t("Apply the reviewed {0} profile import?", source.label), [{ id: "apply", label: t("Apply reviewed editor import") }, { id: "skip", label: t("Skip editor import") }]);
    if (confirmed === undefined) return false;
    if (confirmed === "apply") {
      if (dirty()) { await notify(t("Save or revert unsaved Mermaide settings and keybindings, then preview the import again.")); return false; }
      await applyEditorImport(prepared);
      await extensions(prepared.extensions);
    }
    return true;
  };
  const onboarding = new FirstRunOnboarding({
    get: (key) => context.globalState.get(key), set: async (key, value) => { await context.globalState.update(key, value); }, choose,
    secret: (name) => Promise.resolve(vscode.window.showInputBox({ title: t("Provider key for {0}", name), prompt: t("Sent only to the Agent Core keychain. Never saved in editor settings."), password: true, ignoreFocusOut: true })),
    notify, command: async (command, ...args) => { await vscode.commands.executeCommand(command, ...args); }, importEditor,
    localOnly: async () => { await vscode.workspace.getConfiguration("mermaide").update("network.localOnlyAllowHosts", [], vscode.ConfigurationTarget.Global); await vscode.workspace.getConfiguration("mermaide").update("network.localOnly", true, vscode.ConfigurationTarget.Global); const result = await call("putNetworkMode", { body: { localOnly: true, allowHosts: [] } }); if (!result.ok) throw new Error(t("The Core could not enable local-only mode. Retry before selecting a preset.")); },
    trusted: () => vscode.workspace.isTrusted,
  }, call, t);
  const safely = async (run: () => Promise<unknown>) => {
    try { return await run(); }
    catch { await vscode.window.showWarningMessage(t("Mermaide setup stopped before completing. Check that the Core is running and profile files are readable, then rerun Mermaide: Set Up Mermaide. Existing choices remain saved.")); return "failed"; }
  };
  const command = vscode.commands.registerCommand("mermaide.onboarding.start", () => safely(() => onboarding.run()));
  return { disposable: { dispose: () => { command.dispose(); provider.dispose(); previews.clear(); } }, offer: () => safely(() => onboarding.offer()) };
}
