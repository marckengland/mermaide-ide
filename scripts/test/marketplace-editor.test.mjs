import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import test from "node:test";
import ts from "typescript";
import { createRequire } from "node:module";
const semver = createRequire(new URL("../../core/packages/cli/package.json", import.meta.url))("semver");
function invoke(handler, services, input) {
 let active = true;
 try { return handler({ get: id => { assert.equal(active, true, "service accessor expired after command invocation"); return services[id]; } }, input); }
 finally { active = false; }
}
function importedBindings(source, bindings) {
 const imports = new Set();
 for (const node of ts.createSourceFile("native.ts", source, ts.ScriptTarget.Latest, true).statements) {
  if (ts.isImportDeclaration(node) && node.importClause?.namedBindings && ts.isNamedImports(node.importClause.namedBindings)) {
   for (const item of node.importClause.namedBindings.elements) imports.add(item.name.text);
  }
 }
 return Object.fromEntries(Object.entries(bindings).filter(([name]) => imports.has(name)));
}
function fixture(options = {}) {
 const patch = readFileSync(new URL("../../build/patches/22-builtin-marketplace-editor.patch", import.meta.url), "utf8"), added = patch.split("\n").filter(line => line.startsWith("+") && !line.startsWith("+++")).map(line => line.slice(1)).join("\n");
 const commands = new Map(), calls = [], local = [{ identifier: { id: "acme.sample" }, version: "1.0.0", displayName: "Sample", publisher: "acme", name: "sample", description: "Editor helper", isBuiltin: false, enablementState: 1, local: { manifest: {} } }, { identifier: { id: "builtin.protected" }, version: "1.0.0", isBuiltin: true }];
 const workbench = { local, async queryLocal() { return local; }, async getExtensions(info) { return [{ ...local[0], version: options.oldWrapper ? local[0].version : info[0].version, gallery: { properties: { targetPlatform: options.platform ?? "universal" } }, async getManifest() { if(options.race) local[0].version = "2.0.0"; return {}; } }]; }, async canInstall() { return true; }, async install(id, options) { calls.push(["install", id, options]); local[0].version = options.version; }, async uninstall(item) { calls.push(["remove", item.identifier.id]); local.splice(local.indexOf(item), 1); }, async setEnablement(item, state) { calls.push(["enablement", state]); item.enablementState = state; }, async updateAutoUpdateEnablementFor(item, enabled) { calls.push(["autoUpdate", enabled]); } };
 const services = { workbench, gallery: { async getExtensions(info) { return [{ identifier: { id: info[0].id }, version: info[0].version, properties: { targetPlatform: options.platform ?? "universal" } }]; }, async getManifest() { if(options.race) local[0].version = "2.0.0"; return {}; } }, management: { async canInstall() { return true; }, async installFromGallery(selected, opts) { calls.push(["install", selected, opts]); local[0].version = selected.version; } }, config: { getValue() { return false; } }, enablement: { isEnabled: item => local.find(entry => entry.local === item)?.enablementState === 1 }, trust: { isWorkspaceTrusted: () => true }, environment: {}, files: {} };
 vm.runInNewContext(ts.transpileModule(added.slice(added.indexOf("// Mermaide Marketplace:")), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText, { CommandsRegistry: { registerCommand: (id, handler) => commands.set(id, handler) }, IExtensionsWorkbenchService: "workbench", IWorkbenchExtensionEnablementService: "enablement", IWorkspaceTrustManagementService: "trust", IExtensionGalleryService: "gallery", IWorkbenchExtensionManagementService: "management", ...importedBindings(added, { IConfigurationService: "config" }), IEnvironmentService: "environment", IFileService: "files", semver, EnablementState: { EnabledGlobally: 1, DisabledGlobally: 0 }, CancellationToken: { None: {} } });
 return { calls, local, run: input => invoke(commands.get("mermaide.marketplace.editor"), services, input) };
}
test("native Marketplace refuses unconfirmed, stale, built-in and arbitrary operations", async () => {
 const h = fixture();
 await assert.rejects(h.run({ operation: "remove", id: "acme.sample", version: "1.0.0" }));
 await assert.rejects(h.run({ operation: "remove", id: "builtin.protected", version: "1.0.0", reviewed: true }));
 await assert.rejects(h.run({ operation: "remove", id: "acme.sample", version: "0.9.0", reviewed: true }));
 await assert.rejects(h.run({ operation: "execute", id: "acme.sample", reviewed: true }));
 assert.equal(h.calls.length, 0);
});
test("native Marketplace pins installations without expanding dependencies and returns actual enablement", async () => {
 const h = fixture();
 const rows = await h.run({ operation: "list" }); assert.equal(rows.length, 1); assert.equal(rows[0].id, "acme.sample");
 await h.run({ operation: "update", id: "acme.sample", version: "1.1.0", beforeEnabled: true, before: "1.0.0", reviewed: true });
 assert.equal(h.calls[0][0], "install"); assert.equal(h.calls[0][1].version, "1.1.0"); assert.equal(h.calls[0][2].donotIncludePackAndDependencies, true); assert.equal(h.calls[0][2].pinned, true);
 await h.run({ operation: "disable", id: "acme.sample", version: "1.1.0", beforeEnabled: true, reviewed: true });
 assert.equal((await h.run({ operation: "list" }))[0].enabled, false);
 await h.run({ operation: "remove", id: "acme.sample", version: "1.1.0", beforeEnabled: false, reviewed: true });
 assert.equal((await h.run({ operation: "list" })).length, 0);
});

async function themeFixture(options = {}) {
 const patch = readFileSync(new URL("../../build/patches/22-builtin-marketplace-editor.patch", import.meta.url), "utf8"), added = patch.split("\n").filter(line => line.startsWith("+") && !line.startsWith("+++")).map(line => line.slice(1)).join("\n");
 const commands = new Map(), files = new Map(), removed = [], native = [], scoped = [], global = [];
 const services = { gallery: {}, config: { getValue() { return false; } }, workbench: { local: native, async queryLocal() { return native; }, async uninstall(item) { removed.push(item.identifier.id); native.splice(native.indexOf(item), 1); } }, enablement: { isEnabled() { return true; } }, trust: { isWorkspaceTrusted: () => true }, environment: { userRoamingDataHome: { path: "/profile", fsPath: "/profile" } }, files: { async createFolder() {}, async writeFile(uri, bytes) { files.set(uri.path, bytes.toString()); }, async del() {} }, management: { async canInstall() { return true; }, async getExtensions(locations) { return locations.map(location => ({ location, manifest: JSON.parse(files.get(location.path + "/package.json")) })); }, async installResourceExtension(extension, options) { scoped.push(options); const {manifest,location}=extension; assert.ok(semver.valid(manifest.version), "native resource version must be valid semver"); native.push({identifier:{id:manifest.publisher+"."+manifest.name},version:manifest.version,isWorkspaceScoped:options.isWorkspaceScoped,local:{location}}); }, async installFromLocation(uri) { global.push(uri); const manifest = JSON.parse(files.get(uri.path + "/package.json")); native.push({ identifier: { id: manifest.publisher + "." + manifest.name }, version: manifest.version, local: { location: uri } }); } } };
 const { webcrypto } = await import("node:crypto");
 vm.runInNewContext(ts.transpileModule(added.slice(added.indexOf("// Mermaide Marketplace:")), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText, { CommandsRegistry: { registerCommand: (id, handler) => commands.set(id, handler) }, IExtensionsWorkbenchService: "workbench", IWorkbenchExtensionEnablementService: "enablement", IWorkspaceTrustManagementService: "trust", IEnvironmentService: "environment", IFileService: "files", IWorkbenchExtensionManagementService: "management", IExtensionGalleryService: "gallery", ...importedBindings(added, { IConfigurationService: "config" }), URI: { file: path => ({path}), joinPath: (root, ...paths) => ({ path: root.path + "/" + paths.join("/") }) }, VSBuffer: { fromString: text => Buffer.from(text) }, TextEncoder, semver, crypto: options.numericDigest ? { subtle: { async digest() { const bytes = new Uint8Array(32).fill(0x12); bytes[0] = 1; return bytes.buffer; } } } : webcrypto });
 const run = request => invoke(commands.get("mermaide.marketplace.editor"), services, request);
 return {run,files,removed,native,scoped,global};
}
test("native theme projections contain no code and withdraw only owned generated themes",async()=>{
 const {run,files,removed,native}=await themeFixture();
 await run({ operation: "syncThemes", scope: "a".repeat(32), themes: [{ id: "package:acme/theme", name: "Night", json: '{"type":"dark","colors":{"editor.background":"#112233"}}' }] });
 const manifest = JSON.parse([...files].find(([name]) => name.endsWith("package.json"))[1]);
 assert.equal(manifest.contributes.themes.length, 1); assert.equal(manifest.main, undefined); assert.equal(manifest.browser, undefined); assert.equal(manifest.scripts, undefined);
 await run({ operation: "syncThemes", scope: "a".repeat(32), themes: [] }); assert.equal(removed.length, 1); assert.equal(native.length, 0);
 await assert.rejects(run({ operation: "syncThemes", scope: "a".repeat(32), themes: [{ id: "package:acme/theme", name: "Bad", json: '{"include":"/private/key"}' }] }));
});

test("native install rejects a changed installation and a newly selected platform variant before writing", async () => {
 for(const options of [{race:true},{platform:'darwin-arm64'}]) {const h=fixture(options);await assert.rejects(h.run({operation:'update',id:'acme.sample',version:'1.1.0',before:'1.0.0',beforeEnabled:true,reviewed:true}));assert.equal(h.calls.length,0);}
});

test("native update selects gallery version independently of the installed workbench wrapper", async () => { const h=fixture({oldWrapper:true});await h.run({operation:'update',id:'acme.sample',version:'1.1.0',before:'1.0.0',beforeEnabled:true,reviewed:true});assert.equal(h.local[0].version,'1.1.0'); });

test("native update refuses an older or identical gallery version without side effects", async () => { for (const version of ['0.9.0','1.0.0']) {const h=fixture();await assert.rejects(h.run({operation:'update',id:'acme.sample',version,before:'1.0.0',beforeEnabled:true,reviewed:true}));assert.equal(h.calls.length,0);} });

test("native themes use workspace registrations without profile-global executable authority", async () => {const h=await themeFixture();await h.run({operation:'syncThemes',scope:'a'.repeat(32),themes:[{id:'package:acme/theme',name:'Night',json:'{"type":"dark"}'}]});assert.equal(h.global.length,0);assert.equal(h.scoped.length,1);assert.equal(h.scoped[0].isWorkspaceScoped,true);});

test("queued native commands resolve services within the synchronous command invocation", async () => {
 const h = fixture();
 const results = await Promise.all([h.run({operation:"list"}),h.run({operation:"list"})]);
 assert.equal(results.length,2); assert.equal(results[0][0].id,"acme.sample"); assert.equal(results[1][0].id,"acme.sample"); assert.equal(h.calls.length,0);
});

test("a numeric digest with leading zero still produces a valid native theme version", async () => {
 const h = await themeFixture({ numericDigest: true });
 const result = await h.run({operation:"syncThemes",scope:"a".repeat(32),themes:[{id:"package:acme/theme",name:"Night",json:'{"type":"dark"}'}]});
 assert.equal(result.registered,1); assert.ok(semver.valid(h.native[0].version));
});
