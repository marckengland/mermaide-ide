import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeAll, expect, it } from "vitest";
import { initShellParser } from "@mermaide/policy";
import { PluginCapabilities, capabilityDiff } from "../../src/plugins/capabilities.ts";
import type { PackageManifest } from "../../src/packages/manifest.ts";
const cleanup: string[] = [];
afterEach(() => { for (const root of cleanup.splice(0)) rmSync(root, { recursive: true, force: true }); });
beforeAll(() => initShellParser());
const manifest = (capabilities: PackageManifest["capabilities"]): PackageManifest => ({ name: "fixture", publisher: "example", version: "1.0.0", type: "plugin", main: "main.mjs", license: "MIT", engines: { mermaide: ">=1" }, files: ["LICENSE", "main.mjs"], capabilities });
function fixture(capabilities: PackageManifest["capabilities"]) {
 const root=realpathSync(mkdtempSync(join(tmpdir(),"mermaide-plugin-capabilities-")));cleanup.push(root);
 const roots={workspace:join(root,"ws"),package:join(root,"package"),data:join(root,"data")};for(const dir of Object.values(roots))mkdirSync(dir);mkdirSync(join(roots.workspace,"src"));mkdirSync(join(roots.workspace,"src-other"));
 return {root,roots,caps:new PluginCapabilities(manifest(capabilities),roots)};
}
it("allows declared canonical paths and refuses prefix siblings and undeclared writes",()=>{
 const {roots,caps}=fixture({fs:{read:["${workspace}/src"],write:[]}});
 expect(()=>caps.assertActions([{kind:"read",target:join(roots.workspace,"src","main.ts")}])).not.toThrow();
 expect(()=>caps.assertActions([{kind:"read",target:join(roots.workspace,"src-other","main.ts")}])).toThrow(/capabilit|scope/i);
 expect(()=>caps.assertActions([{kind:"write",target:join(roots.workspace,"src","main.ts")}])).toThrow(/capabilit|scope/i);
});
it("does not follow a workspace symlink outside its reviewed read scope",()=>{
 const {roots,caps}=fixture({fs:{read:["${workspace}/src"]}});symlinkSync(roots.data,join(roots.workspace,"src","escape"));
 expect(()=>caps.assertActions([{kind:"read",target:join(roots.workspace,"src","escape","value.txt")}])).toThrow(/capabilit|scope/i);
});
it("keeps package content immutable even when a manifest requests writing it",()=>{
 expect(()=>fixture({fs:{write:["${package}"]}})).toThrow(/package|immutable/i);
});
it("rejects traversal, path globs and a declared root that escapes through a symlink",()=>{
 for(const declaration of ["${workspace}/../data","${workspace}/src/*","/etc","${unknown}/file"])expect(()=>fixture({fs:{read:[declaration]}})).toThrow();
 const {roots}=fixture({});symlinkSync(roots.data,join(roots.workspace,"link"));
 expect(()=>new PluginCapabilities(manifest({fs:{read:["${workspace}/link"]}}),roots)).toThrow(/scope|escape|outside/i);
});
it("does not turn an admitted future file into an unrestricted directory",()=>{
 const {roots,caps}=fixture({fs:{write:["${data}/state.json"]}});expect(()=>caps.assertActions([{kind:"write",target:join(roots.data,"state.json")}])).not.toThrow();
 mkdirSync(join(roots.data,"state.json"));expect(()=>caps.assertActions([{kind:"write",target:join(roots.data,"state.json","unexpected")}])).toThrow();
});
it("limits network names and ports to the declaration",()=>{
 const {caps}=fixture({network:["*.example.test","127.0.0.1:18443"]});
 expect(()=>caps.assertNetwork("api.example.test",443)).not.toThrow();expect(()=>caps.assertNetwork("127.0.0.1",18443)).not.toThrow();
 for(const [host,port] of [["example.test",443],["evilexample.test",443],["api.example.test",22],["127.0.0.1",80]] as const)expect(()=>caps.assertNetwork(host,port)).toThrow();
});
it("requires an exact declared secret name and refuses Core and launcher authority names",()=>{
 const {caps}=fixture({secrets:["FIXTURE_TOKEN"]});expect(()=>caps.assertSecret("FIXTURE_TOKEN")).not.toThrow();expect(()=>caps.assertSecret("OTHER_TOKEN")).toThrow();
 for(const name of ["MERMAIDE_CORE_TOKEN","NODE_OPTIONS","LD_PRELOAD","DYLD_INSERT_LIBRARIES","HOME","HTTP_PROXY"])expect(()=>fixture({secrets:[name]})).toThrow(/reserved|secret/i);
});
it("admits only a declared simple literal shell command",()=>{
 const {caps,roots}=fixture({shell:["printf *"]});expect(caps.shell("printf hello",roots.workspace)).toEqual(["printf","hello"]);
 for(const command of ["rm file","printf hello && rm file","printf $(id)","env printf hello","TOKEN=x printf hello","printf hello > file","printf hello &"])expect(()=>caps.shell(command,roots.workspace)).toThrow();
});
it("reports added update capabilities without treating a spelling change as prior approval",()=>{
 expect(capabilityDiff({fs:{read:["${workspace}/src"]},network:["*.example.test"]},{fs:{read:["${workspace}/src"],write:["${data}"]},network:["api.example.test"],secrets:["FIXTURE_TOKEN"]})).toEqual([
  {kind:"fs.write",value:"${data}"},{kind:"network",value:"api.example.test"},{kind:"secrets",value:"FIXTURE_TOKEN"}
 ]);
});
it("keeps the active package immutable even when it sits below a broader workspace grant",()=>{const h=fixture({}),pkg=join(h.roots.workspace,"plugin-package");mkdirSync(pkg);const caps=new PluginCapabilities(manifest({fs:{write:["${workspace}"]}}),{...h.roots,package:pkg});expect(()=>caps.assertActions([{kind:"write",target:join(pkg,"main.mjs")}])).toThrow();});
