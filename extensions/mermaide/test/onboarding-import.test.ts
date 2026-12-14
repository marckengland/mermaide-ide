import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { editorPaths } from "../src/onboarding/paths.ts";
import { applyEditorImport, detectEditors, prepareEditorImport } from "../src/onboarding/import.ts";
import { checkExtension } from "../src/onboarding/registry.ts";

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))); });
async function fixture() {
  const home = await mkdtemp(join(tmpdir(), "mermaide-onboarding-")); roots.push(home);
  const source = editorPaths({ platform: "darwin", home })[0]!;
  await mkdir(source.user, { recursive: true }); await mkdir(source.extensions, { recursive: true });
  await writeFile(join(source.user, "settings.json"), '{ // preferences\n "editor.fontSize": 16, "editor.tabSize": 4, "provider.apiKey": "fixture-secret", "terminal.integrated.env.osx": {"TOKEN":"fixture-secret"}, "editor.codeActionsOnSave": {"source.fixAll": "always"}, }');
  await writeFile(join(source.user, "keybindings.json"), '[{"key":"ctrl+l","command":"cursorDown"},{"key":"ctrl+t","command":"workbench.action.terminal.new"},{"key":"ctrl+k","command":"cursorUp","args":{"token":"fixture-secret"}}]');
  await writeFile(join(source.extensions, "extensions.json"), '[{"identifier":{"id":"safe.editor"}},{"identifier":{"id":"safe.editor"}},{"identifier":{"id":"../malicious"}}]');
  const target = join(home, "mermaide", "User"); await mkdir(target, { recursive: true });
  return { home, source, target };
}

describe("first-run editor import", () => {
  it("detects isolated editor installs and maps the known OS paths", async () => {
    const { home, source } = await fixture();
    expect(await detectEditors(editorPaths({ platform: "darwin", home }))).toEqual([source]);
    expect(editorPaths({ platform: "linux", home, xdgConfigHome: join(home, "config") })[1]?.user).toBe(join(home, "config", "Cursor", "User"));
    expect(editorPaths({ platform: "win32", home, appData: join(home, "Roaming") })[2]?.user).toBe(join(home, "Roaming", "Kiro", "User"));
  });
  it("previews only admitted preferences and shortcuts, then preserves existing target choices and JSONC", async () => {
    const { source, target } = await fixture();
    await writeFile(join(target, "settings.json"), '{ // retain this\n "editor.fontSize": 20, }');
    const preview = await prepareEditorImport(source, target);
    expect(preview.settings).toEqual({ "editor.tabSize": 4 });
    expect(preview.keybindings).toEqual([{ key: "ctrl+l", command: "cursorDown" }]);
    expect(preview.extensions).toEqual(["safe.editor"]);
    expect(preview.skipped).toContain("provider.apiKey");
    expect(JSON.stringify({ settings: preview.settings, keybindings: preview.keybindings, skipped: preview.skipped })).not.toContain("fixture-secret");
    await applyEditorImport(preview);
    const saved = await readFile(join(target, "settings.json"), "utf8");
    expect(saved).toContain("// retain this"); expect(saved).toContain('"editor.fontSize": 20'); expect(saved).toContain('"editor.tabSize": 4');
    expect(await readFile(join(source.user, "settings.json"), "utf8")).toContain("fixture-secret");
  });
  it("refuses a stale target before writing either file", async () => {
    const { source, target } = await fixture(); const preview = await prepareEditorImport(source, target);
    await writeFile(join(target, "keybindings.json"), "[]\n");
    await expect(applyEditorImport(preview)).rejects.toThrow("changed");
    await expect(readFile(join(target, "settings.json"))).rejects.toMatchObject({ code: "ENOENT" });
  });
  it("refuses a changed source before applying an old preview", async () => {
    const { source, target } = await fixture(); const preview = await prepareEditorImport(source, target);
    await writeFile(join(source.user, "settings.json"), '{"editor.tabSize":8}');
    await expect(applyEditorImport(preview)).rejects.toThrow("changed");
  });
});

describe("Open VSX import admission", () => {
  it("checks both the exact extension identity and a verified namespace", async () => {
    const seen: string[] = [];
    const request = async (url: string) => { seen.push(url); return url.endsWith("/safe") ? { verified: true } : { namespace: "safe", name: "editor", version: "1.2.3", targetPlatform: "universal", downloads: { universal: "https://open-vsx.org/universal.vsix" } }; };
    expect(await checkExtension("safe.editor", request)).toMatchObject({ id: "safe.editor", available: true, version: "1.2.3" });
    expect(seen).toEqual(["https://open-vsx.org/api/safe", "https://open-vsx.org/api/safe/editor"]);
    expect(await checkExtension("safe.editor", async () => ({ verified: false }))).toMatchObject({ available: false });
    expect(await checkExtension("safe.editor", async (url) => url.endsWith("/safe") ? { verified: true } : { namespace: "other", name: "editor", version: "1" })).toMatchObject({ available: false });
  });
  it("reports missing, failed, and malformed entries without installing anything", async () => {
    expect(await checkExtension("../bad", async () => { throw new Error("must not request"); })).toMatchObject({ available: false });
    expect(await checkExtension("safe.missing", async () => { throw new Error("offline"); })).toMatchObject({ available: false });
  });
});
it("rejects nonregular import files and malformed JSONC before writing", async () => {
  const { source, target } = await fixture();
  await writeFile(join(source.user, "settings.json"), '{"editor.tabSize":');
  await expect(prepareEditorImport(source, target)).rejects.toThrow();
  await expect(readFile(join(target, "settings.json"))).rejects.toMatchObject({ code: "ENOENT" });
  await rm(join(source.user, "settings.json"));
  await mkdir(join(source.user, "settings.json"));
  await expect(prepareEditorImport(source, target)).rejects.toThrow("regular file");
  await expect(readFile(join(target, "settings.json"))).rejects.toMatchObject({ code: "ENOENT" });
});
it.each(["dependencies", "bundledExtensions", "extensionDependencies", "extensionPack"])("rejects an automatic install closure declared in %s", async (field) => {
  const request = async (url: string) => url.endsWith("/safe") ? { verified: true } : { namespace: "safe", name: "editor", version: "1.2.3", [field]: ["unchecked.extension"] };
  expect(await checkExtension("safe.editor", request)).toMatchObject({ available: false });
});
it.each([
  { dependencies: true }, { bundledExtensions: null }, { extensionPack: "unchecked.extension" },
  { hasDependencies: true }, { hasExtensionDependencies: "true" }, { hasExtensionPack: true },
  { hasBundledExtensions: true }, { ExtensionDependencies: ["unchecked.extension"] },
])("rejects malformed or ambiguous dependency declarations %j", async (metadata) => {
  const request = async (url: string) => url.endsWith("/safe") ? { verified: true } : { namespace: "safe", name: "editor", version: "1.2.3", ...metadata };
  expect(await checkExtension("safe.editor", request)).toMatchObject({ available: false });
});
it("allows explicit empty dependency and pack lists", async () => {
  const request = async (url: string) => url.endsWith("/safe") ? { verified: true } : { namespace: "safe", name: "editor", version: "1.2.3", targetPlatform: "universal", downloads: { universal: "https://open-vsx.org/universal.vsix" }, dependencies: [], bundledExtensions: [], extensionDependencies: [], extensionPack: [], hasDependencies: false };
  expect(await checkExtension("safe.editor", request)).toMatchObject({ available: true, version: "1.2.3" });
});
it.each([
  { targetPlatform: "darwin-arm64", downloads: { "darwin-arm64": "https://open-vsx.org/darwin.vsix" } },
  { targetPlatform: "universal", downloads: { universal: "https://open-vsx.org/universal.vsix", "darwin-arm64": "https://open-vsx.org/darwin.vsix" } },
  { targetPlatform: "universal", downloads: { universal: "https://open-vsx.org/universal.vsix" }, allTargetPlatformVersions: [{ version: "1.2.3", targetPlatforms: [{ targetPlatform: "universal", active: true }, { targetPlatform: "darwin-arm64", active: true }] }] },
  { targetPlatform: "universal", downloads: {} },
  { targetPlatform: "universal", downloads: { universal: null } },
  { targetPlatform: "universal", downloads: { universal: "https://open-vsx.org/universal.vsix" }, allTargetPlatformVersions: [{ version: "1.2.3", targetPlatforms: ["darwin-arm64"] }] },
  {},
])("requires manual review for mixed or unresolved platform metadata %j", async (metadata) => {
  const request = async (url: string) => url.endsWith("/safe") ? { verified: true } : { namespace: "safe", name: "editor", version: "1.2.3", ...metadata };
  expect(await checkExtension("safe.editor", request)).toMatchObject({ available: false, reason: "platform_variants_require_review" });
});
it("refuses a universal default lookup whose native target-specific artifact has an unchecked dependency", async () => {
  const requested: string[] = [];
  const request = async (url: string) => {
    requested.push(url);
    if (url.endsWith("/safe")) return { verified: true };
    if (url.includes("darwin-arm64")) return { namespace: "safe", name: "editor", version: "1.2.3", targetPlatform: "darwin-arm64", dependencies: [{ namespace: "unchecked", extension: "dependency" }] };
    return { namespace: "safe", name: "editor", version: "1.2.3", targetPlatform: "universal", dependencies: [], downloads: { universal: "https://open-vsx.org/universal.vsix", "darwin-arm64": "https://open-vsx.org/darwin.vsix" } };
  };
  expect(await checkExtension("safe.editor", request)).toMatchObject({ available: false, reason: "platform_variants_require_review" });
  expect(requested).toEqual(["https://open-vsx.org/api/safe", "https://open-vsx.org/api/safe/editor"]);
});
it("admits known universal-only metadata including its explicit version variants", async () => {
  const request = async (url: string) => url.endsWith("/safe") ? { verified: true } : { namespace: "safe", name: "editor", version: "1.2.3", targetPlatform: "universal", downloads: { universal: "https://open-vsx.org/universal.vsix" }, allTargetPlatformVersions: [{ version: "1.2.3", targetPlatforms: [{ targetPlatform: "universal", active: true, removed: false }] }] };
  expect(await checkExtension("safe.editor", request)).toMatchObject({ available: true, version: "1.2.3" });
});
