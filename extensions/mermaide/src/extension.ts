import { workspaceHash } from "../../../core/packages/cli/src/discovery.ts";
import { MarketplaceHost } from "./marketplace/host.ts";
import { textViews } from "./api/text-views.ts";
import { ExtensionApiHost } from "./api/host.ts";
import type { MermaideApi } from "@mermaide/extension-api";
import{registerCrew}from"./crew/ui.ts";
import { assertRemoteWorkspace } from "./remote/workspace.ts";
import { createMonitorNotifications } from "./notifications/monitors.ts";
import { registerLocalModels } from "./local-models/ui.ts";
import { registerDoctor } from "./doctor/ui.ts";
import { registerGitWorkflow } from './specs/git-ui.ts';
import { reviewPresentation } from "./reviews/ui.ts";
import { storeBillingCredential } from "./billing/credential.ts";
import { registerRouting } from "./routing.ts";
import { registerMessagingSetup } from "./messaging.ts";
import { registerExternalAgents } from "./external-agents.ts";
import { registerCompanion } from "./companion/ui.ts";
import { registerStorage } from "./storage/ui.ts";
import { execFile } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { ChatSelection, DEFAULT_SELECTION, SessionId, type CoreState } from "@mermaide/protocol";
import * as vscode from "vscode";
import { CoreBridge } from "./bridge/bridge.ts";
import { ChangesModel } from "./changes/model.ts";
import { registerChanges } from "./changes/ui.ts";
import { WebviewRelay } from "./bridge/relay.ts";
import { ChatComposer } from "./chat/composer.ts";
import { ReferenceResolver, TerminalOutput } from "./chat/references.ts";
import { ChatStore, type CoreCall } from "./chat/store.ts";
import { ChatSync } from "./chat/sync.ts";
import type { CoreLaunch } from "./bridge/supervisor.ts";
import { describeSandbox, fetchSandboxStatus, SANDBOX_SETUP_URL } from "./sandbox/status.ts";
import { DiagnosticsForwarder } from "./diagnostics/forward.ts";
import { EditorActions, PromptTemplates } from "./editor/requests.ts";
import { registerEditorIntegration } from "./editor/ui.ts";
import { registerCommitMessages } from "./editor/commit-ui.ts";
import { WorkspaceNavigator } from "./editor/navigation.ts";
import { terminalProfileEnv } from "./editor/terminal-profile.ts";
import { createSessionNotifications } from "./notifications/ui.ts";
import { createBudgetWarnings } from "./notifications/budgets.ts";
import { CliHandoff } from "./chat/cli.ts";
import { ProcessesModel } from "./processes/model.ts";
import { registerProcesses } from "./processes/ui.ts";
import { ProcessList, ProcessOutput } from "@mermaide/protocol";
import { HookFileEventForwarder } from "./hooks/file-events.ts";
import { HooksModel } from "./hooks/model.ts";
import { registerHooks } from "./hooks/ui.ts";
import { registerProjectReview } from "./project/ui.ts";
import { registerSpecTasks } from "./specs/ui.ts";
import { registerSpecMap } from "./specs/map-ui.ts";
import { registerSkills } from "./skills/ui.ts";
import { registerWorktrees } from "./worktrees/ui.ts";
import { registerBoard } from "./board/ui.ts";
import { registerOnboarding } from "./onboarding/ui.ts";
import { registerSpecWorkflows } from "./specs/workflows-ui.ts";
import { SpecsModel } from "./specs/view.ts";
import { registerSpecsView } from "./specs/view-ui.ts";
import { registerTaskLenses } from "./specs/lens-ui.ts";
import { McpModel } from "./mcp/model.ts";
import { registerMcp } from "./mcp/ui.ts";
import { coreDataDir, DogfoodLog, ideLogPath, watchExtensionErrors } from "./dogfood/log.ts";
import { describeUsage, UsageStatus, usageSession, type UsageSnapshot } from "./usage/status.ts";
import { CHAT_VIEW, ChatViews } from "./webviews/chat-views.ts";
import { NetworkModeSync, type LocalOnlySettings } from "./privacy/network-sync.ts";
import { CONNECTORS_PANEL, MEMORY_PANEL, DECISIONS_PANEL, STORAGE_PANEL, HOOKS_PANEL, PanelHost, PRIVACY_PANEL, SETTINGS_PANEL, USAGE_PANEL } from "./webviews/panels.ts";

let bridge: CoreBridge | undefined;
let dogfood: DogfoodLog | undefined;

/** The last agent, model, and effort picked in the chat: the default for new sessions (R2.10). */
const DEFAULTS_KEY = "mermaide.chat.defaults";

/** Save-dialog filters by file extension. */
const SAVE_FILTERS: Readonly<Record<string, Record<string, string[]>>> = { csv: { CSV: ["csv"] }, md: { Markdown: ["md"] }, json: { JSON: ["json"] } };

/**
 * Where the Core lives: `<appRoot>/core` in a built Mermaide (build/scripts/bundle-core.mjs),
 * or the `mermaide.core.path` setting when developing against a source checkout.
 */
function findCore(log: vscode.LogOutputChannel): Pick<CoreLaunch, "node" | "entry"> | undefined {
  const configured = vscode.workspace.getConfiguration("mermaide").get<string>("core.path");
  if (configured) {
    // A folder with the bundle layout, or a file to run with this machine's `node`.
    const bundled = join(configured, process.platform === "win32" ? "node.exe" : "node");
    if (existsSync(bundled)) return { node: bundled, entry: [join(configured, "mermaide.mjs")] };
    return { node: "node", entry: [configured] };
  }
  const core = join(vscode.env.appRoot, "core");
  const node = join(core, process.platform === "win32" ? "node.exe" : "node");
  if (!existsSync(node)) {
    log.error(`No Agent Core at ${core}. Set mermaide.core.path when running from source.`);
    return undefined;
  }
  return { node, entry: [join(core, "mermaide.mjs")] };
}

/** The folder this window's Core serves. Windows without a folder share a scratch workspace. */
function workspaceFolder(): string {
  const folder = vscode.workspace.workspaceFolders?.find((candidate) => candidate.uri.scheme === "file");
  if (folder) return folder.uri.fsPath;
  const scratch = join(homedir(), ".mermaide", "scratch");
  mkdirSync(scratch, { recursive: true, mode: 0o700 });
  return scratch;
}

function describe(state: CoreState): { text: string; tooltip: string; error: boolean } {
  switch (state.kind) {
    case "starting":
      return { text: "$(loading~spin) Mermaide Core", tooltip: "The Agent Core is starting", error: false };
    case "healthy":
      return { text: "$(pass) Mermaide Core", tooltip: `The Agent Core is running (version ${state.version}, pid ${state.pid}). Click for its logs.`, error: false };
    case "restarting":
      return { text: "$(sync~spin) Mermaide Core", tooltip: `The Agent Core ${state.reason}. Restarting in ${Math.round(state.inMs / 1000)} s (attempt ${state.attempt}). Click for its logs.`, error: true };
    case "failed":
      return { text: "$(error) Mermaide Core", tooltip: `${state.reason}. Click for the logs.`, error: true };
    case "stopped":
      return { text: "$(circle-slash) Mermaide Core", tooltip: "The Agent Core is stopped", error: false };
    default: {
      const _exhaustive: never = state;
      return _exhaustive;
    }
  }
}

/** IDE network settings, passed to the Core's Egress service as environment variables. */
function networkEnv(): NodeJS.ProcessEnv {
  const http = vscode.workspace.getConfiguration("http");
  const network = vscode.workspace.getConfiguration("mermaide.network");
  const env: NodeJS.ProcessEnv = {};
  const proxy = http.get<string>("proxy");
  if (proxy) {
    env.HTTPS_PROXY = proxy;
    env.HTTP_PROXY = proxy;
  }
  const noProxy = http.get<string[]>("noProxy");
  if (noProxy && noProxy.length > 0) env.NO_PROXY = noProxy.join(",");
  const caFiles = network.get<string[]>("caFiles");
  if (caFiles && caFiles.length > 0) env.MERMAIDE_CA_FILES = caFiles.join(process.platform === "win32" ? ";" : ":");
  if (network.get<boolean>("localOnly")) env.MERMAIDE_LOCAL_ONLY = "1";
  const allow = network.get<string[]>("localOnlyAllowHosts");
  if (allow && allow.length > 0) env.MERMAIDE_LOCAL_ONLY_ALLOW = allow.join(",");
  return env;
}

/**
 * Local-only mode's settings (R24.3), machine scope, so a workspace can't turn it off. The
 * default values are removed rather than written, so user settings don't collect them.
 */
const localOnlySettings = {
  read: () => {
    const network = vscode.workspace.getConfiguration("mermaide.network");
    return { localOnly: network.get<unknown>("localOnly"), allowHosts: network.get<unknown>("localOnlyAllowHosts") };
  },
  write: async (settings: LocalOnlySettings) => {
    const network = vscode.workspace.getConfiguration("mermaide.network");
    await network.update("localOnly", settings.localOnly ? true : undefined, vscode.ConfigurationTarget.Global);
    await network.update("localOnlyAllowHosts", settings.allowHosts.length > 0 ? [...settings.allowHosts] : undefined, vscode.ConfigurationTarget.Global);
  },
};
/** The reply language (R4.7): the IDE's display language, and the setting that overrides it. */
function languageEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { MERMAIDE_DISPLAY_LANGUAGE: vscode.env.language };
  const reply = vscode.workspace.getConfiguration("mermaide.agent").get<string>("replyLanguage")?.trim();
  if (reply) env.MERMAIDE_REPLY_LANGUAGE = reply;
  return env;
}

/** Terminal profile and write limits, passed to each Core launch. */
function editorRuntimeEnv(): NodeJS.ProcessEnv {
  const platform = process.platform === "win32" ? "windows" : process.platform === "darwin" ? "osx" : "linux";
  const terminal = vscode.workspace.getConfiguration("terminal.integrated");
  const config = vscode.workspace.getConfiguration("mermaide");
  return terminalProfileEnv({ platform: process.platform, detectedShell: vscode.env.shell, defaultProfile: terminal.get(`defaultProfile.${platform}`), profiles: terminal.get(`profiles.${platform}`), env: process.env, exists: existsSync, timeoutSec: config.get("shell.defaultTimeoutSec"), maxRewriteTokens: config.get("agent.maxRewriteTokens") });
}

/** Loop guard settings (R2.7), passed to the Core as environment variables. */
function loopGuardEnv(): NodeJS.ProcessEnv {
  const guards = vscode.workspace.getConfiguration("mermaide.agent.loopGuards");
  const env: NodeJS.ProcessEnv = {};
  if (guards.get<boolean>("enabled") === false) env.MERMAIDE_LOOP_GUARDS = "0";
  if (guards.get<boolean>("modelCheck") === false) env.MERMAIDE_LOOP_MODEL_CHECK = "0";
  const limits: readonly (readonly [string, string])[] = [
    ["readOnlyLimit", "MERMAIDE_LOOP_READ_ONLY_LIMIT"],
    ["toolCallRepeats", "MERMAIDE_LOOP_TOOL_REPEATS"],
    ["textRepeats", "MERMAIDE_LOOP_TEXT_REPEATS"],
  ];
  for (const [key, name] of limits) {
    const value = guards.get<number>(key);
    if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) env[name] = String(value);
  }
  return env;
}

export function activate(context: vscode.ExtensionContext): MermaideApi {
  const log = vscode.window.createOutputChannel("Mermaide Core", { log: true });
  context.subscriptions.push(log);
  // The local dogfood record (task 3.10): this window's session, Core exits, and this
  // extension's errors, next to the Core's dogfood.db. Nothing is sent anywhere.
  const recordDogfood = vscode.workspace.getConfiguration("mermaide.dogfood").get<boolean>("record") !== false && process.env.MERMAIDE_DOGFOOD !== "0";
  const record = new DogfoodLog({ path: recordDogfood ? ideLogPath(coreDataDir(process.env, homedir())) : undefined, onError: (line) => log.warn(line) });
  dogfood = record;
  record.record("window_start", vscode.version);
  context.subscriptions.push({ dispose: watchExtensionErrors({ log: record, extensionPath: context.extensionPath }) });
  try {
    return activateWith(context, log, record);
  } catch (error) {
    record.error("activate", error);
    throw error;
  }
}

function activateWith(context: vscode.ExtensionContext, log: vscode.LogOutputChannel, record: DogfoodLog): MermaideApi {

  const status = vscode.window.createStatusBarItem("mermaide.core", vscode.StatusBarAlignment.Left, 100);
  status.name = "Mermaide Core";
  status.command = "mermaide.core.showLogs";
  context.subscriptions.push(status);
  const render = (state: CoreState) => {
    const view = describe(state);
    status.text = view.text;
    status.tooltip = view.tooltip;
    status.backgroundColor = view.error ? new vscode.ThemeColor("statusBarItem.errorBackground") : undefined;
    status.accessibilityInformation = { label: `Mermaide Core: ${state.kind}` };
    status.show();
  };

  context.subscriptions.push(
    vscode.commands.registerCommand("mermaide.core.showLogs", () => log.show(true)),
    vscode.commands.registerCommand("mermaide.core.restart", async () => {
      log.info("Restart requested");
      await bridge?.restart();
    }),
    // For tests and support: what the extension host knows about the Core.
    vscode.commands.registerCommand("mermaide.core.status", () => ({ state: bridge?.state ?? { kind: "stopped" }, pid: bridge?.pid })),
  );

  // Usage in the status bar (R15.4): this session's cost, today's cost, and the cache hit rate.
  const usageItem = vscode.window.createStatusBarItem("mermaide.usage", vscode.StatusBarAlignment.Left, 99);
  usageItem.name = vscode.l10n.t("Mermaide Usage");
  usageItem.command = "mermaide.usage.open";
  context.subscriptions.push(usageItem);
  let lastSnapshot: UsageSnapshot | undefined;
  const renderUsage = (snapshot: UsageSnapshot | undefined) => {
    lastSnapshot = snapshot;
    const view = describeUsage(snapshot, (message, ...args) => vscode.l10n.t(message, ...args));
    usageItem.text = view.text;
    usageItem.tooltip = view.tooltip;
    usageItem.accessibilityInformation = { label: view.tooltip.split("\n").slice(0, 3).join(". ") };
    usageItem.show();
  };
  // "Sandbox: off" (R10.10): shown only while the Core reports no OS sandbox; links to setup.
  const sandboxItem = vscode.window.createStatusBarItem("mermaide.sandbox", vscode.StatusBarAlignment.Left, 98);
  sandboxItem.name = vscode.l10n.t("Mermaide Sandbox");
  sandboxItem.command = { command: "vscode.open", title: vscode.l10n.t("Sandbox setup"), arguments: [vscode.Uri.parse(SANDBOX_SETUP_URL)] };
  sandboxItem.backgroundColor = new vscode.ThemeColor("statusBarItem.warningBackground");
  context.subscriptions.push(sandboxItem);
  const renderSandbox = (status: Parameters<typeof describeSandbox>[0]) => {
    const view = describeSandbox(status, (message, ...args) => vscode.l10n.t(message, ...args));
    sandboxItem.text = view.text;
    sandboxItem.tooltip = view.tooltip;
    sandboxItem.accessibilityInformation = { label: view.label };
    if (view.visible) sandboxItem.show();
    else sandboxItem.hide();
  };
  context.subscriptions.push(
    // For tests and support: what the sandbox status-bar item shows.
    vscode.commands.registerCommand("mermaide.sandbox.status", () => ({ visible: sandboxItem.text !== "", text: sandboxItem.text })),
  );
  const panels = new PanelHost(context.extensionUri, () => bridge);
  const marketplace = new MarketplaceHost({
    owner: () => bridge?.core,
    scope: () => workspaceHash(root),
    trusted: () => vscode.workspace.isTrusted,
    call: (route, request) => bridge ? bridge.call(route, request) : Promise.resolve({ ok: false, error: { status: 503, code: "unavailable", message: vscode.l10n.t("The Agent Core is not connected.") } }),
    native: input => Promise.resolve(vscode.commands.executeCommand("mermaide.marketplace.editor", input)),
    openReport: async url => {
      const open = vscode.l10n.t("Open report draft");
      if (await vscode.window.showInformationMessage(vscode.l10n.t("Review the report before submitting it. Do not include secrets or private project contents."), { modal: true }, open) !== open) return false;
      return vscode.env.openExternal(vscode.Uri.parse(url));
    },
  });
  const marketplaceTimer = setInterval(() => { void marketplace.syncThemes().catch(() => {}); }, 30000);
  context.subscriptions.push(marketplace, { dispose: () => clearInterval(marketplaceTimer) }, vscode.commands.registerCommand("mermaide.marketplace.open", () => {
    void marketplace.syncThemes().catch(() => {});
    panels.show({ entry: "marketplace", viewType: "mermaide.marketplace", title: vscode.l10n.t("Mermaide Marketplace"), grant: { routes: new Set(["listMarketplace", "refreshMarketplace", "prepareMarketplace", "applyMarketplace", "reportMarketplace", "inspectMarketplaceEditor", "getMarketplaceItem"]), call: marketplace.call } });
  }));

  const reviews = reviewPresentation((route,request) => bridge ? bridge.call(route,request) : Promise.resolve({ok:false,error:{status:503,code:"unavailable",message:"The Agent Core is not connected."}}));
  context.subscriptions.push(reviews, vscode.commands.registerCommand("mermaide.reviews.open", () => panels.show(reviews.spec)));
  context.subscriptions.push(
    { dispose: () => panels.dispose() },
    vscode.commands.registerCommand("mermaide.usage.open", () => panels.show(USAGE_PANEL)),
    vscode.commands.registerCommand("mermaide.memory.open",()=>panels.show(MEMORY_PANEL)),
    vscode.commands.registerCommand("mermaide.decisions.open", () => panels.show(DECISIONS_PANEL)),
    vscode.commands.registerCommand("mermaide.storage.open", () => panels.show(STORAGE_PANEL)),
    vscode.commands.registerCommand("mermaide.settings.open", () => panels.show(SETTINGS_PANEL)),
    vscode.commands.registerCommand("mermaide.connectors.open", () => panels.show(CONNECTORS_PANEL)),
    vscode.commands.registerCommand("mermaide.privacy.open", () => panels.show(PRIVACY_PANEL)),
    // For tests and support: what the usage status-bar item shows.
    vscode.commands.registerCommand("mermaide.usage.status", () => ({ text: usageItem.text, snapshot: lastSnapshot ?? null })),
  );

  // One chat store for every chat view (R1.5), fed by the Core's events.
  const coreCall: CoreCall = (route, request) => bridge?.call(route, request) ?? Promise.resolve({ ok: false, error: { status: 503, code: "unavailable", message: "The Agent Core isn't running." } });
  context.subscriptions.push(vscode.commands.registerCommand("mermaide.billing.storeCredential", () => storeBillingCredential({
    call:coreCall, translate:message=>vscode.l10n.t(message),
    input:async options => vscode.window.showInputBox({...options,ignoreFocusOut:true}),
    notice:message=>{void vscode.window.showInformationMessage(message);},
  })));
  const remembered = ChatSelection.safeParse(context.globalState.get(DEFAULTS_KEY));
  const chat = new ChatStore({ call: coreCall, onLog: (line) => log.info(line), defaults: remembered.success ? remembered.data : DEFAULT_SELECTION });
  const terminals = new TerminalOutput();
  context.subscriptions.push(terminals);
  const references = new ReferenceResolver({ call: coreCall, terminals });
  let cliHandoff: CliHandoff | undefined;
  let publicApi: ExtensionApiHost;
  const composer = new ChatComposer(chat, {
    extensionCommand:(id,args,sessionId)=>publicApi.command(id,args,sessionId),
    call: coreCall,
    resolve: (chips) => references.resolve(chips),
    pick: (kind) => references.pick(kind),
    chooseExportFormat: async () => {
      const picked = await vscode.window.showQuickPick(
        [
          { label: vscode.l10n.t("Markdown"), description: vscode.l10n.t("For reading and sharing"), format: "markdown" as const },
          { label: vscode.l10n.t("JSON"), description: vscode.l10n.t("Every stored message, tool output included"), format: "json" as const },
        ],
        { placeHolder: vscode.l10n.t("Export the session as") },
      );
      return picked?.format;
    },
    save: async (exported) => {
      const saved = await saveFile(exported.filename, exported.content);
      if (!saved.ok) throw new Error(saved.error.message);
      return saved.value;
    },
    openInCli: (sessionId) => cliHandoff?.open(sessionId) ?? Promise.resolve({ ok: false, error: { status: 503, code: "unavailable", message: vscode.l10n.t("Open in CLI is not available.") } }),
    rememberDefaults: (defaults) => void context.globalState.update(DEFAULTS_KEY, defaults),
    t: (message, ...args) => vscode.l10n.t(message, ...args),
  });
  const root = workspaceFolder();
  assertRemoteWorkspace(root, vscode.env.remoteName, process.env.MERMAIDE_REMOTE_WORKSPACE);
  const navigator = new WorkspaceNavigator({ workspace: root, call: coreCall, open: async ({ file, startLine, endLine }) => { await vscode.commands.executeCommand("vscode.open", vscode.Uri.file(file), { selection: new vscode.Range(startLine - 1, 0, endLine - 1, 0) }); } });
  const openWorkspaceLink = (href: string) => navigator.open({ href });
  const chatSync = new ChatSync(chat, { composer, openLink: openWorkspaceLink });
  context.subscriptions.push(registerCommitMessages(coreCall));
  context.subscriptions.push(registerGitWorkflow(coreCall));
  // "Mermaide: Set Up Project" (R4.6), the same as typing /init in the composer. Task 6.6 moves
  // /init into the commands registry; this command stays as its palette entry.
  context.subscriptions.push(
    vscode.commands.registerCommand("mermaide.setup.project", async () => {
      const started = await composer.setUpProject();
      if (!started.ok) {
        void vscode.window.showErrorMessage(vscode.l10n.t("Project setup didn't start: {0}", started.error.message));
        return started;
      }
      void vscode.commands.executeCommand(`${CHAT_VIEW}.focus`);
      return started;
    }),
  );
  // Without a Core to run, chat views still sync with the store and say why nothing arrives.
  const offline = new WebviewRelay();
  const chatViews = new ChatViews({ enrich:(route,value)=>publicApi.enrich(route,value), extensionUri: context.extensionUri, relay: () => bridge?.relay ?? offline, sync: chatSync, readArtifact: params => coreCall("getArtifact", { params }) });
  const displayApiText=textViews(context);
  publicApi = new ExtensionApiHost({call:coreCall,changed:()=>bridge?.relay.contributionsChanged(),
    action:(id,run)=>vscode.commands.registerCommand(id,run),
    reference:async(id,provider,signal)=>{const query=await vscode.window.showInputBox({prompt:provider.label});if(query===undefined||signal.aborted)return;chatSync.compose([references.extensionChip(id,()=>provider.resolve(query,signal),signal)]);await vscode.commands.executeCommand(`${CHAT_VIEW}.focus`);},
    display:async(title,text)=>{if(typeof text!=="string"||text.length>100000)throw Error("Extension view output limit.");await displayApiText(title,text);},
  });
  context.subscriptions.push(publicApi,vscode.commands.registerCommand("mermaide.api.open",async()=>{
    const choice=await vscode.window.showQuickPick(publicApi.entries(),{placeHolder:vscode.l10n.t("Open an extension contribution")});
    if(choice&&publicApi.entries().includes(choice))await vscode.commands.executeCommand(choice);
  }));
  context.subscriptions.push(chatViews.register(), { dispose: () => chatViews.dispose() }, { dispose: () => chatSync.dispose() });
  // Editor integration (R35.1–R35.3): Cmd/Ctrl+L, Cmd/Ctrl+Shift+L, the context submenu's quick
  // actions, and "Ask Mermaide to fix", with prompts from the prompt library's templates.
  const processCall = async (route: Parameters<CoreCall>[0], request: Parameters<CoreCall>[1]) => { const result = await coreCall(route, request); if (!result.ok) throw new Error(result.error.message); return result.value; };
  const processesModel = new ProcessesModel({
    list: async () => ProcessList.parse(await processCall("listProcesses", {})).processes,
    output: async (id) => ProcessOutput.parse(await processCall("getProcessOutput", { params: { id } })),
    stop: (id) => processCall("stopProcess", { params: { id } }),
    keep: (id, keep) => processCall("keepProcess", { params: { id }, body: { keep } }),
    endSession: (id) => processCall("endSession", { params: { id } }),
  });
  context.subscriptions.push(registerProcesses({ model: processesModel, t: (message, ...args) => vscode.l10n.t(message, ...args), log: (line) => log.info(line) }), { dispose: () => processesModel.dispose() });
  const editorActions = new EditorActions({ store: chat, composer, sync: chatSync, templates: new PromptTemplates(coreCall) });
  context.subscriptions.push(registerEditorIntegration({ actions: editorActions, references, chatView: CHAT_VIEW, log: (line) => log.info(line) }));
  // The Changes view (R1.7): the chat's session's reviewable changes, and hunk accept and reject.
  const changes = new ChangesModel({ call: coreCall, onLog: (line) => log.info(line) });
  context.subscriptions.push(
    registerChanges({ model: changes, t: (message, ...args) => vscode.l10n.t(message, ...args), root: () => vscode.Uri.file(root), log: (line) => log.info(line), extensionUri: context.extensionUri }),
    { dispose: () => changes.dispose() },
    { dispose: chat.store.subscribe((state) => changes.setSession(state.activeSessionId)) },
  );
  changes.setSession(chat.state.activeSessionId);
  // The Hooks view (R5, task 4.6): hooks by scope and trigger, the starter quality gates, the
  // guided form, and hooks drafted from a description (shown as a diff before they're written).
  const hooksModel = new HooksModel({ call: coreCall, onLog: (line) => log.info(line) });
  const hooks = registerHooks({
    model: hooksModel,
    call: coreCall,
    t: (message, ...args) => vscode.l10n.t(message, ...args),
    log: (line) => log.info(line),
    openForm: () => panels.show(HOOKS_PANEL),
    session: () => {
      const id = SessionId.safeParse(chat.state.activeSessionId);
      return id.success ? id.data : null;
    },
    root,
  });
  context.subscriptions.push(hooks.disposable, { dispose: () => hooksModel.dispose() });
  // "Review Project Commands" (R3.5, task 5.4): the Core's detected project.json shown as a diff,
  // confirmed as shown or after an edit; a cloned repo's file waits here until it's confirmed.
  context.subscriptions.push(registerProjectReview({ call: coreCall, t: (message, ...args) => vscode.l10n.t(message, ...args), log: (line) => log.info(line) }));
  // Spec tasks (R3.4–R3.6, task 5.5): run one task or all, stop a run, show a receipt, and add
  // property-test tasks, from the palette until 5.7's Specs view; `mermaide.task` events show progress.
  const specTasks = registerSpecTasks({ call: coreCall, t: (message, ...args) => vscode.l10n.t(message, ...args), log: (line) => log.info(line), openSession: async id => { await chat.select(id); await vscode.commands.executeCommand("mermaide.chat.focus"); } });
  context.subscriptions.push(specTasks.disposable);
  context.subscriptions.push(registerSpecMap({ workspace: root, call: coreCall, panels, showReceipt: specTasks.showReceipt }));
  // The Plan and Bug Fix workflows (R3.8, task 5.6): Execute Plan, Reproduce Bug, Fix Bug, and Stop
  // Bug Fix from the palette until 5.7's Specs view; `mermaide.bugfix` events show progress.
  const specWorkflows = registerSpecWorkflows({ call: coreCall, t: (message, ...args) => vscode.l10n.t(message, ...args), log: (line) => log.info(line) });
  context.subscriptions.push(specWorkflows.disposable);
  // The Specs view (R3.4, R3.7, task 5.7): specs by root with their phase, documents, and tasks; the
  // approve bar and stale banner on the active spec document. Spec, task, and Bug Fix events load it again.
  const specsModel = new SpecsModel({ call: coreCall, onLog: (line) => log.info(line) });
  context.subscriptions.push(registerSpecsView({ model: specsModel, t: (message, ...args) => vscode.l10n.t(message, ...args), log: (line) => log.info(line), root, openLink: openWorkspaceLink }), { dispose: () => specsModel.dispose() });
  // CodeLens and hovers in a spec's tasks.md: Run Task, Show Receipt, status from receipts, and the task's criteria.
  context.subscriptions.push(registerTaskLenses({ model: specsModel, t: (message, ...args) => vscode.l10n.t(message, ...args), root }));
  // The MCP view (R6.3, task 4.7): servers by scope with their status and tools; enable, disable,
  // reconnect, and sign in without a restart. `mcp.status` events load it again.
  const mcpModel = new McpModel({
    call: coreCall,
    onLog: (line) => log.info(line),
    meterThreshold: () => {
      const value = vscode.workspace.getConfiguration("mermaide").get<number>("mcp.schemaTokenThreshold");
      return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : undefined;
    },
  });
  context.subscriptions.push(registerMcp({ model: mcpModel, t: (message, ...args) => vscode.l10n.t(message, ...args), log: (line) => log.info(line), root }), { dispose: () => mcpModel.dispose() });
  const skills = registerSkills({ call: coreCall, panels, t: (message, ...args) => vscode.l10n.t(message, ...args) });
  context.subscriptions.push(skills.disposable);
  context.subscriptions.push(registerWorktrees(coreCall));
  context.subscriptions.push(registerRouting(coreCall));
  context.subscriptions.push(registerMessagingSetup());
  context.subscriptions.push(registerExternalAgents(coreCall, async id => { await chat.select(id); await vscode.commands.executeCommand("mermaide.chat.focus"); }));
  context.subscriptions.push(registerCrew(coreCall));
  const taskBoard = registerBoard(coreCall, panels,(route,value)=>publicApi.enrich(route,value));
  context.subscriptions.push(taskBoard.disposable);
  context.subscriptions.push(registerLocalModels(coreCall));
  context.subscriptions.push(registerDoctor(coreCall));
  const onboarding = registerOnboarding(context, coreCall);
  context.subscriptions.push(onboarding.disposable);
  const found = findCore(log);
  context.subscriptions.push(vscode.commands.registerCommand("mermaide.dogfood.report", () => showDogfoodReport(found)));
  if (!found) {
    void onboarding.offer();
    record.record("extension_error", "the Agent Core isn't installed in this build");
    render({ kind: "failed", reason: "The Agent Core isn't installed in this build" });
    offline.setState({ kind: "failed", reason: "The Agent Core isn't installed in this build" });
    renderUsage(undefined);
    return publicApi.api;
  }
  registerStorage(context, { ...found, workspace: root }, () => bridge);
  const dataDir = process.env.MERMAIDE_CORE_DATA_DIR;
  cliHandoff = new CliHandoff({ ...found, platform: process.platform, workspace: root, dataDir: dataDir || join(homedir(), ".mermaide", "data"), healthy: () => bridge?.state.kind === "healthy", hasSession: (id) => chat.state.sessions.some((session) => session.id === id), launch: (plan) => { const terminal = vscode.window.createTerminal({ ...plan, name: vscode.l10n.t("Mermaide CLI") }); terminal.show(false); } });
  context.subscriptions.push(vscode.commands.registerCommand("mermaide.chat.openInCli", async () => {
    const sessionId = chat.state.activeSessionId;
    if (!sessionId) { void vscode.window.showInformationMessage(vscode.l10n.t("Open a saved session before opening it in CLI.")); return; }
    const result = await cliHandoff!.open(sessionId);
    if (!result.ok) void vscode.window.showWarningMessage(result.error.message);
    return result;
  }));
  // Local-only mode (R24.3) follows the settings live: the Core gets them in its environment at
  // each start (the env is read per spawn) and through `putNetworkMode` on every change and each
  // time it becomes healthy. The Privacy page's toggle writes the settings first.
  const networkSync = new NetworkModeSync({ settings: localOnlySettings, call: (route, request) => bridge?.call(route, request) ?? Promise.resolve({ ok: false, error: { status: 503, code: "unavailable", message: "The Agent Core isn't running." } }), log: (line) => log.info(line) });
  bridge = new CoreBridge({
    launch: { ...found, workspace: root,...(vscode.env.remoteName==="mermaide-ssh"?{daemonOnly:true}:{}), env: () => ({ ...networkEnv(), ...loopGuardEnv(), ...languageEnv(), ...editorRuntimeEnv(), ...(record.enabled ? { MERMAIDE_DOGFOOD_SESSION: record.sessionId } : { MERMAIDE_DOGFOOD: "0" }) }), ...(dataDir ? { dataDir } : {}) },
    onLog: (line) => log.append(`${line}\n`),
    save: saveFile,
    command: (command) => void vscode.commands.executeCommand(command),
    network: (mode) => networkSync.set(mode),
  });
  const active = bridge;
  context.subscriptions.push(
    vscode.workspace.onDidChangeConfiguration((event) => {
      if ((event.affectsConfiguration("mermaide.network.localOnly") || event.affectsConfiguration("mermaide.network.localOnlyAllowHosts")) && active.state.kind === "healthy") void networkSync.apply();
    }),
  );
  const usage = new UsageStatus({ call: (route, request) => active.call(route, request), onChange: renderUsage });
  context.subscriptions.push({ dispose: () => usage.dispose() });
  // The editor's diagnostics go to the Core for the agent's lsp tool (R33.5): changes as they
  // happen, and everything again each time the Core becomes healthy.
  const diagnostics = new DiagnosticsForwarder({ call: (route, request) => active.call(route, request), root, read: (file) => vscode.languages.getDiagnostics(vscode.Uri.file(file)), log: (line) => log.info(line) });
  const editorDiagnostics = () => vscode.languages.getDiagnostics().flatMap(([uri, list]) => (uri.scheme === "file" ? [[uri.fsPath, list] as const] : []));
  context.subscriptions.push(
    { dispose: () => diagnostics.dispose() },
    vscode.languages.onDidChangeDiagnostics((event) => {
      if (active.state.kind === "healthy") diagnostics.changed(event.uris.filter((uri) => uri.scheme === "file").map((uri) => uri.fsPath));
    }),
  );
  // File events for hooks (R5.1): saves, and files created or deleted on disk, to the Core's
  // PostFileSave, PostFileCreate, and PostFileDelete triggers. Only while the Core is healthy.
  const hookEvents = new HookFileEventForwarder({ call: (route, request) => active.call(route, request), root, log: (line) => log.info(line) });
  const fileWatcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(root, "**/*"), false, true, false);
  const whenHealthy = (send: (file: string) => void) => (uri: vscode.Uri) => {
    if (uri.scheme === "file" && active.state.kind === "healthy") send(uri.fsPath);
  };
  context.subscriptions.push(
    { dispose: () => hookEvents.dispose() },
    fileWatcher,
    vscode.workspace.onDidSaveTextDocument((document) => whenHealthy((file) => hookEvents.saved(file))(document.uri)),
    fileWatcher.onDidCreate(whenHealthy((file) => hookEvents.created(file))),
    fileWatcher.onDidDelete(whenHealthy((file) => hookEvents.deleted(file))),
  );
  const companionControls = registerCompanion({ call: coreCall, selected: () => chat.state.activeSessionId, identity: () => bridge?.pid, open: async id => { await chat.select(id); await vscode.commands.executeCommand("mermaide.chat.focus"); } });
  context.subscriptions.push(companionControls);
  const notifications = createSessionNotifications(async (id) => { await chat.select(id); await vscode.commands.executeCommand("mermaide.chat.focus"); }, coreCall);
  const budgetWarnings = createBudgetWarnings();
  const monitorNotifications=createMonitorNotifications(async id=>{await chat.select(id);await vscode.commands.executeCommand("mermaide.chat.focus");});
  context.subscriptions.push({ dispose: () => notifications.dispose() });
  bridge.onEvent((event) => {
    const eventData=event.data&&typeof event.data==="object"?event.data as Record<string,unknown>:{};
    const eventSession=eventData.sessionId??(event.type.startsWith("session.")?eventData.id:undefined);
    if(typeof eventSession==="string")publicApi.event({type:event.type,sessionId:eventSession});
    notifications.handle(event);
    void taskBoard.notifications.handle(event);
    companionControls.handle(event);
    void budgetWarnings(event);
    void monitorNotifications(event);
    if (event.type === "model.usage") usage.noteUsage(usageSession(event.data));
    chat.handle(event);
    changes.handle(event);
    mcpModel.handle(event);
    specTasks.handle(event);
    specWorkflows.handle(event);
    specsModel.handle(event);
    skills.handle(event);
    processesModel.handle(event);
  });
  bridge.onReset(() => {
    chatViews.invalidateArtifacts();
    notifications.reset();
    taskBoard.notifications.reset();
    companionControls.reset();
    processesModel.reset();
    void chat.refresh();
    void changes.refresh();
    void hooks.refresh();
    void mcpModel.refresh();
    void specsModel.refresh();
    void skills.refresh();
  });
  bridge.onState((state) => {
    if (state.kind !== "healthy") chatViews.invalidateArtifacts();
    if (state.kind !== "healthy") notifications.reset();
    if (state.kind !== "healthy") taskBoard.notifications.reset();
    record.observeCoreState(state);
    render(state);
    log.info(`Core state: ${JSON.stringify(state)}`);
    if (state.kind === "healthy") {
      void onboarding.offer();
      void processesModel.refresh();
      if(vscode.env.remoteName!=="mermaide-ssh")void networkSync.apply();
      usage.schedule(0);
      void fetchSandboxStatus((route, request) => active.call(route, request)).then(renderSandbox);
      void diagnostics.resync(editorDiagnostics());
      void chat.refresh();
      void changes.refresh();
      void hooks.refresh();
      void mcpModel.refresh();
      void specsModel.refresh();
      void skills.refresh();
    }
    else { processesModel.reset(); if (state.kind !== "restarting") renderUsage(undefined); }
  });
  render(bridge.state);
  renderUsage(undefined);
  bridge.start();
  return publicApi.api;
}

/** Save a webview's export where the user picks, never anywhere else. */
async function saveFile(filename: string, content: string): Promise<{ readonly ok: true; readonly value: string | null } | { readonly ok: false; readonly error: { status: number; code: string; message: string } }> {
  const folder = vscode.workspace.workspaceFolders?.find((candidate) => candidate.uri.scheme === "file")?.uri ?? vscode.Uri.file(homedir());
  const extension = filename.slice(filename.lastIndexOf(".") + 1).toLowerCase();
  const target = await vscode.window.showSaveDialog({ defaultUri: vscode.Uri.joinPath(folder, filename), filters: SAVE_FILTERS[extension] ?? {}, saveLabel: vscode.l10n.t("Export") });
  if (!target) return { ok: true, value: null };
  try {
    await vscode.workspace.fs.writeFile(target, new TextEncoder().encode(content));
    return { ok: true, value: target.fsPath };
  } catch (error) {
    return { ok: false, error: { status: 0, code: "write_failed", message: error instanceof Error ? error.message : String(error) } };
  }
}

/**
 * Mermaide: Show Dogfood Report. Runs `mermaide dogfood` with the bundled Core (read-only) and
 * shows its text in an editor. The full gate, with the security corpora and the issue log, is
 * `npm run dogfood:gate` in the source repository.
 */
async function showDogfoodReport(found: Pick<CoreLaunch, "node" | "entry"> | undefined): Promise<void> {
  if (!found) {
    void vscode.window.showErrorMessage(vscode.l10n.t("The dogfood report needs the Agent Core, and it isn't installed in this build."));
    return;
  }
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const output = await new Promise<{ readonly ok: true; readonly text: string } | { readonly ok: false; readonly message: string }>((resolve) =>
    execFile(found.node, [...found.entry, "dogfood", "--data-dir", coreDataDir(process.env, homedir())], { env, timeout: 30_000, maxBuffer: 4 * 1024 * 1024, windowsHide: true }, (error, stdout, stderr) =>
      resolve(error ? { ok: false, message: (stderr || error.message).trim().split("\n").slice(-3).join(" ") } : { ok: true, text: stdout }),
    ),
  );
  if (!output.ok) {
    void vscode.window.showErrorMessage(vscode.l10n.t("Couldn't build the dogfood report: {0}", output.message));
    return;
  }
  const document = await vscode.workspace.openTextDocument({ content: output.text, language: "plaintext" });
  await vscode.window.showTextDocument(document, { preview: true });
}

export async function deactivate(): Promise<void> {
  await bridge?.dispose();
  bridge = undefined;
  dogfood?.record("window_end");
  dogfood = undefined;
}
