import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";

const controls = vi.hoisted(() => ({ commands: new Map<string, () => Promise<unknown>>(), execute: vi.fn(async () => undefined), pick: vi.fn(), notice: vi.fn(async () => undefined), show: vi.fn(async () => undefined), input: vi.fn(), documents: [] as unknown[] }));
const previewProviders = vi.hoisted(() => new Map<string, { provideTextDocumentContent(uri: { toString(): string }): string }>());
const dirtyBuffers = vi.hoisted(() => [] as { isDirty: boolean; uri: { scheme: string; fsPath: string } }[]);
vi.mock("vscode", () => ({
  commands: { registerCommand: (name: string, run: () => Promise<unknown>) => { controls.commands.set(name, run); return { dispose() { controls.commands.delete(name); } }; }, executeCommand: controls.execute },
  window: { showQuickPick: controls.pick, showInformationMessage: controls.notice, showWarningMessage: controls.notice, showTextDocument: controls.show, showInputBox: controls.input },
  workspace: { isTrusted: false, textDocuments: dirtyBuffers,
    registerTextDocumentContentProvider: (scheme: string, provider: { provideTextDocumentContent(uri: { toString(): string }): string }) => { previewProviders.set(scheme, provider); return { dispose() { previewProviders.delete(scheme); } }; },
    openTextDocument: async (value: unknown) => { const uri = value as { scheme?: string; toString(): string }; const provider = uri.scheme ? previewProviders.get(uri.scheme) : undefined; const document = provider ? { content: provider.provideTextDocumentContent(uri) } : value; controls.documents.push(document); return document; },
    getConfiguration: () => ({ get: () => "", update: async () => undefined }) },
  Uri: { parse: (value: string) => ({ scheme: value.split(":")[0], toString: () => value }) },
  ConfigurationTarget: { Global: 1 },
  l10n: { t: (message: string, ...args: unknown[]) => message.replace(/\{(\d+)\}/g, (_match, index: string) => String(args[Number(index)])) },
}));
import { registerOnboarding } from "../src/onboarding/ui.ts";
import type { ExtensionContext } from "vscode";
import type { CoreCall } from "../src/chat/store.ts";
const fakeOnboardingCore: CoreCall = async (route, request) => {
  if (route === "getOpenVsxMetadata") {
    const namespace = request.params?.namespace, extension = request.query?.extension;
    const response = await fetch(`https://open-vsx.org/api/${namespace}${extension ? `/${extension}` : ""}`);
    return { ok: true, value: JSON.parse(await response.text()) as unknown };
  }
  return { ok: false, error: { status: 503, code: "unavailable", message: "offline" } };
};
const roots: string[] = [];
afterEach(async () => { controls.commands.clear(); controls.documents.length = 0; vi.clearAllMocks(); await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))); });
it("registers a rerunnable command and opens a sanitized import preview in an isolated clean profile", async () => {
  const root = await mkdtemp(join(tmpdir(), "mermaide-onboarding-ui-")); roots.push(root);
  const user = join(root, "Code", "User"); await mkdir(user, { recursive: true });
  await writeFile(join(user, "settings.json"), '{"editor.tabSize":3,"openai.apiKey":"fixture-secret"}');
  const target = join(root, "Mermaide", "User");
  const saved = new Map<string, unknown>();
  const context = { globalStorageUri: { fsPath: join(target, "globalStorage", "mermaide.mermaide") }, globalState: { get: (key: string) => saved.get(key), update: async (key: string, value: unknown) => { saved.set(key, value); } } } as unknown as ExtensionContext;
  controls.pick.mockImplementation(async (choices: { id: string }[]) => choices.find((choice) => choice.id === "vscode") ?? choices.find((choice) => choice.id === "apply") ?? undefined);
  const setup = registerOnboarding(context, fakeOnboardingCore, { candidates: [{ id: "vscode", label: "VS Code", user, extensions: join(root, ".vscode", "extensions") }] });
  expect(controls.commands.has("mermaide.onboarding.start")).toBe(true);
  await controls.commands.get("mermaide.onboarding.start")!();
  expect(JSON.stringify(controls.documents)).toContain('editor.tabSize'); expect(JSON.stringify(controls.documents)).not.toContain("fixture-secret");
  expect(await readFile(join(target, "settings.json"), "utf8")).toContain('"editor.tabSize": 3');
  expect(controls.execute).not.toHaveBeenCalled();
  setup.disposable.dispose();
});
afterEach(() => { vi.unstubAllGlobals(); });
it("contacts Open VSX only after explicit selection and installs only the selected verified version", async () => {
  const root = await mkdtemp(join(tmpdir(), "mermaide-onboarding-extensions-")); roots.push(root);
  const user = join(root, "Code", "User"), sourceExtensions = join(root, ".vscode", "extensions");
  await mkdir(user, { recursive: true }); await mkdir(sourceExtensions, { recursive: true });
  await writeFile(join(user, "settings.json"), '{}');
  await writeFile(join(sourceExtensions, "extensions.json"), '[{"identifier":{"id":"safe.editor"}},{"identifier":{"id":"missing.extension"}}]');
  const target = join(root, "Mermaide", "User"); const saved = new Map<string, unknown>();
  const context = { globalStorageUri: { fsPath: join(target, "globalStorage", "mermaide.mermaide") }, globalState: { get: (key: string) => saved.get(key), update: async (key: string, value: unknown) => { saved.set(key, value); } } } as unknown as ExtensionContext;
  const requested: string[] = [];
  vi.stubGlobal("fetch", async (url: string) => { requested.push(url); const body = url.endsWith("/safe") ? { verified: true } : url.endsWith("/safe/editor") ? { namespace: "safe", name: "editor", version: "1.2.3", targetPlatform: "universal", downloads: { universal: "https://open-vsx.org/universal.vsix" } } : { verified: false }; return { ok: true, text: async () => JSON.stringify(body) }; });
  controls.pick.mockImplementation(async (choices: { id?: string; entry?: unknown }[], options: { canPickMany?: boolean }) => {
    if (choices.some((choice) => choice.id === "check")) expect(requested).toEqual([]);
    if (options.canPickMany) return choices.slice(0, 1);
    return ["vscode", "apply", "check", "install"].map((id) => choices.find((choice) => choice.id === id)).find(Boolean);
  });
  const setup = registerOnboarding(context, fakeOnboardingCore, { candidates: [{ id: "vscode", label: "VS Code", user, extensions: sourceExtensions }] });
  await controls.commands.get("mermaide.onboarding.start")!();
  expect(controls.execute).toHaveBeenCalledExactlyOnceWith("workbench.extensions.installExtension", "safe.editor@1.2.3");
  expect(requested).toHaveLength(5);
  expect(JSON.stringify(controls.documents)).toContain("missing.extension");
  setup.disposable.dispose();
});
afterEach(() => { dirtyBuffers.length = 0; });
it("refuses an import when the active settings buffer has unsaved changes", async () => {
  const root = await mkdtemp(join(tmpdir(), "mermaide-onboarding-dirty-")); roots.push(root);
  const user = join(root, "Code", "User"); await mkdir(user, { recursive: true });
  await writeFile(join(user, "settings.json"), '{"editor.tabSize":3}');
  const target = join(root, "Mermaide", "User"); const saved = new Map<string, unknown>();
  dirtyBuffers.push({ isDirty: true, uri: { scheme: "file", fsPath: join(target, "settings.json") } });
  const context = { globalStorageUri: { fsPath: join(target, "globalStorage", "mermaide.mermaide") }, globalState: { get: (key: string) => saved.get(key), update: async (key: string, value: unknown) => { saved.set(key, value); } } } as unknown as ExtensionContext;
  controls.pick.mockImplementation(async (choices: { id: string }[]) => choices.find((choice) => choice.id === "vscode") ?? choices.find((choice) => choice.id === "apply"));
  const setup = registerOnboarding(context, fakeOnboardingCore, { candidates: [{ id: "vscode", label: "VS Code", user, extensions: join(root, ".vscode", "extensions") }] });
  await controls.commands.get("mermaide.onboarding.start")!();
  await expect(readFile(join(target, "settings.json"))).rejects.toMatchObject({ code: "ENOENT" });
  expect(controls.notice).toHaveBeenCalledWith(expect.stringContaining("unsaved"));
  expect(controls.execute).not.toHaveBeenCalled();
  setup.disposable.dispose();
});
async function registryReviewFixture() {
  const root = await mkdtemp(join(tmpdir(), "mermaide-onboarding-policy-")); roots.push(root);
  const user = join(root, "Code", "User"), sourceExtensions = join(root, ".vscode", "extensions");
  await mkdir(user, { recursive: true }); await mkdir(sourceExtensions, { recursive: true });
  await writeFile(join(user, "settings.json"), '{}');
  await writeFile(join(sourceExtensions, "extensions.json"), '[{"identifier":{"id":"safe.editor"}}]');
  const target = join(root, "Mermaide", "User"), saved = new Map<string, unknown>();
  const context = { globalStorageUri: { fsPath: join(target, "globalStorage", "mermaide.mermaide") }, globalState: { get: (key: string) => saved.get(key), update: async (key: string, value: unknown) => { saved.set(key, value); } } } as unknown as ExtensionContext;
  return registerOnboarding(context, fakeOnboardingCore, { candidates: [{ id: "vscode", label: "VS Code", user, extensions: sourceExtensions }] });
}
it.each(["lookup consent", "extension selection", "publisher lookup"])("rechecks live local-only policy at %s before any later registry request or install", async (changeAt) => {
  const vscode = await import("vscode"); let localOnly = false; const requested: string[] = [];
  vi.spyOn(vscode.workspace, "getConfiguration").mockImplementation(() => {
    const snapshot = localOnly;
    return { get: (key: string) => key === "network.localOnly" ? snapshot : "", update: async () => undefined } as unknown as ReturnType<typeof vscode.workspace.getConfiguration>;
  });
  vi.stubGlobal("fetch", async (url: string) => {
    requested.push(url);
    if (changeAt === "publisher lookup") localOnly = true;
    return { ok: true, text: async () => JSON.stringify(url.endsWith("/safe") ? { verified: true } : { namespace: "safe", name: "editor", version: "1.2.3", targetPlatform: "universal", downloads: { universal: "https://open-vsx.org/universal.vsix" } }) };
  });
  controls.pick.mockImplementation(async (choices: { id?: string }[], options: { canPickMany?: boolean }) => {
    if (choices.some((choice) => choice.id === "check") && changeAt === "lookup consent") localOnly = true;
    if (options.canPickMany) { if (changeAt === "extension selection") localOnly = true; return choices.slice(0, 1); }
    return ["vscode", "apply", "check", "install"].map((id) => choices.find((choice) => choice.id === id)).find(Boolean);
  });
  const setup = await registryReviewFixture();
  await controls.commands.get("mermaide.onboarding.start")!();
  expect(requested).toHaveLength(changeAt === "lookup consent" ? 0 : changeAt === "publisher lookup" ? 1 : 2);
  expect(controls.execute).not.toHaveBeenCalled();
  setup.disposable.dispose();
});
it("never installs an extension whose registry metadata would auto-install an unchecked dependency or pack", async () => {
  const requested: string[] = [];
  vi.stubGlobal("fetch", async (url: string) => { requested.push(url); return { ok: true, text: async () => JSON.stringify(url.endsWith("/safe") ? { verified: true } : { namespace: "safe", name: "editor", version: "1.2.3", targetPlatform: "universal", downloads: { universal: "https://open-vsx.org/universal.vsix" }, dependencies: [{ namespace: "unchecked", extension: "dependency" }], bundledExtensions: [{ namespace: "unchecked", extension: "pack-member" }] }) }; });
  controls.pick.mockImplementation(async (choices: { id?: string }[], options: { canPickMany?: boolean }) => options.canPickMany ? choices.slice(0, 1) : ["vscode", "apply", "check", "install"].map((id) => choices.find((choice) => choice.id === id)).find(Boolean));
  const setup = await registryReviewFixture();
  await controls.commands.get("mermaide.onboarding.start")!();
  expect(controls.execute).not.toHaveBeenCalled();
  expect(requested).toHaveLength(2);
  expect(JSON.stringify(controls.documents)).toContain("safe.editor");
  setup.disposable.dispose();
});
it("refuses a selected extension if its apply-time metadata newly declares a dependency", async () => {
  const requested: string[] = [];
  vi.stubGlobal("fetch", async (url: string) => { requested.push(url); return { ok: true, text: async () => JSON.stringify(url.endsWith("/safe") ? { verified: true } : { namespace: "safe", name: "editor", version: "1.2.3", targetPlatform: "universal", downloads: { universal: "https://open-vsx.org/universal.vsix" }, ...(requested.length > 2 ? { dependencies: [{ namespace: "unchecked", extension: "dependency" }] } : {}) }) }; });
  controls.pick.mockImplementation(async (choices: { id?: string }[], options: { canPickMany?: boolean }) => options.canPickMany ? choices.slice(0, 1) : ["vscode", "apply", "check", "install"].map((id) => choices.find((choice) => choice.id === id)).find(Boolean));
  const setup = await registryReviewFixture();
  await controls.commands.get("mermaide.onboarding.start")!();
  expect(requested).toHaveLength(4);
  expect(controls.execute).not.toHaveBeenCalled();
  setup.disposable.dispose();
});
it("preserves startup gallery denial even when settings are cleared during profile selection", async () => {
  const vscode = await import("vscode"); let customGallery = true; const requested: string[] = [];
  vi.spyOn(vscode.workspace, "getConfiguration").mockImplementation(() => {
    const snapshot = customGallery;
    return { get: (key: string) => key === "gallery.serviceUrl" && snapshot ? "https://gallery.invalid" : "", update: async () => undefined } as unknown as ReturnType<typeof vscode.workspace.getConfiguration>;
  });
  vi.stubGlobal("fetch", async (url: string) => { requested.push(url); throw new Error("must not contact a registry"); });
  controls.pick.mockImplementation(async (choices: { id?: string }[], options: { canPickMany?: boolean }) => { customGallery = false; return options.canPickMany ? choices.slice(0, 1) : ["vscode", "apply", "check", "install"].map((id) => choices.find((choice) => choice.id === id)).find(Boolean); });
  const setup = await registryReviewFixture();
  await controls.commands.get("mermaide.onboarding.start")!();
  expect(requested).toEqual([]); expect(controls.execute).not.toHaveBeenCalled();
  setup.disposable.dispose();
});
it("never invokes the native installer when a universal default has a same-version platform variant", async () => {
  const requested: string[] = [];
  vi.stubGlobal("fetch", async (url: string) => { requested.push(url); return { ok: true, text: async () => JSON.stringify(url.endsWith("/safe") ? { verified: true } : { namespace: "safe", name: "editor", version: "1.2.3", targetPlatform: "universal", downloads: { universal: "https://open-vsx.org/universal.vsix" }, allTargetPlatformVersions: [{ version: "1.2.3", targetPlatforms: [{ targetPlatform: "universal", active: true }, { targetPlatform: "darwin-arm64", active: true }] }] }) }; });
  controls.pick.mockImplementation(async (choices: { id?: string }[], options: { canPickMany?: boolean }) => options.canPickMany ? choices.slice(0, 1) : ["vscode", "apply", "check", "install"].map((id) => choices.find((choice) => choice.id === id)).find(Boolean));
  const setup = await registryReviewFixture();
  await controls.commands.get("mermaide.onboarding.start")!();
  expect(requested).toHaveLength(2); expect(controls.execute).not.toHaveBeenCalled();
  expect(JSON.stringify(controls.documents)).toContain("Requires manual review: platform-specific artifacts");
  setup.disposable.dispose();
});
it("uses authenticated Core metadata calls and never fetches from the extension", async () => {
  const root = await mkdtemp(join(tmpdir(), "mermaide-onboarding-core-registry-")); roots.push(root);
  const user = join(root, "Code", "User"), sourceExtensions = join(root, ".vscode", "extensions");
  await mkdir(user, { recursive: true }); await mkdir(sourceExtensions, { recursive: true });
  await writeFile(join(user, "settings.json"), '{}'); await writeFile(join(sourceExtensions, "extensions.json"), '[{"identifier":{"id":"safe.editor"}}]');
  const target = join(root, "Mermaide", "User"), saved = new Map<string, unknown>();
  const context = { globalStorageUri: { fsPath: join(target, "globalStorage", "mermaide.mermaide") }, globalState: { get: (key: string) => saved.get(key), update: async (key: string, value: unknown) => { saved.set(key, value); } } } as unknown as ExtensionContext;
  const directFetch = vi.fn(async () => { throw new Error("Extension traffic must use Core"); }); vi.stubGlobal("fetch", directFetch);
  const called: unknown[] = [];
  const setup = registerOnboarding(context, async (route, request) => {
    called.push([route, request]);
    if (route === "getOpenVsxMetadata") return { ok: true, value: request.query?.extension ? { namespace: "safe", name: "editor", version: "1.2.3", targetPlatform: "universal", downloads: { universal: "https://open-vsx.org/universal.vsix" } } : { verified: true } };
    return { ok: false, error: { status: 503, code: "unavailable", message: "offline" } };
  }, { candidates: [{ id: "vscode", label: "VS Code", user, extensions: sourceExtensions }] });
  controls.pick.mockImplementation(async (choices: { id?: string }[], options: { canPickMany?: boolean }) => options.canPickMany ? choices.slice(0, 1) : ["vscode", "apply", "check", "install"].map((id) => choices.find((choice) => choice.id === id)).find(Boolean));
  await controls.commands.get("mermaide.onboarding.start")!();
  expect(called.filter((entry) => Array.isArray(entry) && entry[0] === "getOpenVsxMetadata")).toEqual([
    ["getOpenVsxMetadata", { params: { namespace: "safe" } }], ["getOpenVsxMetadata", { params: { namespace: "safe" }, query: { extension: "editor" } }],
    ["getOpenVsxMetadata", { params: { namespace: "safe" } }], ["getOpenVsxMetadata", { params: { namespace: "safe" }, query: { extension: "editor" } }],
  ]);
  expect(directFetch).not.toHaveBeenCalled(); expect(controls.execute).toHaveBeenCalledExactlyOnceWith("workbench.extensions.installExtension", "safe.editor@1.2.3");
  setup.disposable.dispose();
});
