import { build } from "esbuild";
import { execFile } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { packPackage, inspectPackage, countersignPackage } from "../../core/packages/cli/src/packages/format.ts";
import { canonical } from "../../core/packages/cli/src/packages/signatures.ts";

/** Run the shipped embedding module and its real OS worker; Core gates have separate integration coverage. */
export async function verifyPlugins({ node, artifacts, environment, check, modelCalls }) {
  const before = modelCalls(), root = mkdtempSync(join(artifacts, "plugin-host-"));
  const windows = process.platform === "win32";
  const restricted = process.platform === "linux" || windows;
  const platformName = windows ? "Windows" : "Linux";
  const refusalMarker = `${platformName.toLowerCase()}-plugin-refused-before-entry`;
  try {
    const workspace = join(root, "workspace"), allowed = join(workspace, "allowed"); mkdirSync(workspace); mkdirSync(allowed);
    const publisher = generateKeyPairSync("ed25519"), marketplace = generateKeyPairSync("ed25519");
    const manifest = { name: "host-fixture", publisher: "fixture", version: "1.0.0", type: "plugin", main: "main.mjs", license: "MIT", engines: { mermaide: ">=0.0.0" }, files: ["LICENSE", "main.mjs"], capabilities: { fs: { read: ["${workspace}/allowed"], write: ["${workspace}/allowed"] }, secrets: ["FIXTURE_SECRET"] } };
    const code = `import{readFileSync}from'node:fs';import{spawnSync}from'node:child_process';export const tools=[{name:'exercise',description:'Packaged fixture',inputSchema:{type:'object'},async run(args,api){if(args.mode==='write')return api.callTool('write',{path:args.path,content:'packaged plugin edit'});if(args.mode==='secret')return{output:await api.secret('FIXTURE_SECRET')};let raw=false,child=false;try{readFileSync(${JSON.stringify(join(workspace, "private.txt"))});raw=true}catch{}try{child=!spawnSync('/bin/echo',['forbidden']).error}catch{}return{output:JSON.stringify({raw,child,ambient:process.env.MERMAIDE_CORE_TOKEN??null})}}}];`;
    const entry = restricted ? `throw new Error("The ${platformName} plugin fixture was evaluated.");\n` + code : code;
    const original = packPackage([{ path: "LICENSE", bytes: Buffer.from("MIT fixture"), executable: false }, { path: "main.mjs", bytes: Buffer.from(entry), executable: false }, { path: "mermaide-package.json", bytes: Buffer.from(canonical(manifest)), executable: false }], publisher.privateKey);
    const bytes = countersignPackage(original, { key: marketplace.privateKey, registry: "fixture/registry", scan: { status: "passed", subject: inspectPackage(original).contentDigest, scanner: "fixture", version: "1", at: "2026-11-15T00:00:00.000Z" } });
    const bundled=await build({entryPoints:["samples/plugin-api/index.ts"],bundle:true,platform:"node",target:"node24",format:"esm",write:false,logLevel:"silent"});
    const modernManifest={...manifest,version:"1.1.0",capabilities:{}};
    const modernOriginal=packPackage([{path:"LICENSE",bytes:Buffer.from("MIT fixture"),executable:false},{path:"main.mjs",bytes:Buffer.from(bundled.outputFiles[0].text),executable:false},{path:"mermaide-package.json",bytes:Buffer.from(canonical(modernManifest)),executable:false}],publisher.privateKey);
    const modernArchive=join(root,"sdk.mpkg");writeFileSync(modernArchive,countersignPackage(modernOriginal,{key:marketplace.privateKey,registry:"fixture/registry",scan:{status:"passed",subject:inspectPackage(modernOriginal).contentDigest,scanner:"fixture",version:"1",at:"2026-11-15T00:00:00.000Z"}}));
    const archive = join(root, "fixture.mpkg"), driver = join(root, "driver.mjs"); writeFileSync(archive, bytes); writeFileSync(join(workspace, "private.txt"), "private fixture");
    const trust = { publisher: { namespace: "fixture", key: publisher.publicKey.export({ type: "spki", format: "pem" }) }, marketplace: { registry: "fixture/registry", key: marketplace.publicKey.export({ type: "spki", format: "pem" }) } };
    writeFileSync(driver, `import{PluginRuntime,Sandbox}from${JSON.stringify(pathToFileURL(join(dirname(node), "plugin-host.mjs")).href)};import{readFileSync,writeFileSync,existsSync}from'node:fs';import{resolve,join}from'node:path';import assert from'node:assert/strict';
const workspace=${JSON.stringify(workspace)},root=${JSON.stringify(root)},calls=[],runtime=new PluginRuntime({root:join(root,'runtime'),workspace,sandbox:await Sandbox.detect(),redact:text=>text.replaceAll('disposable-secret','[REDACTED]'),broker:{prepare(name,args){return{actions:[{kind:'write',target:resolve(workspace,args.path)}],async run(){calls.push(name);writeFileSync(resolve(workspace,args.path),args.content);return{output:'written',editedFiles:[args.path]}}}},async secret(){return'disposable-secret'},async network(){return false}}});
try {
  const reviewArchive = () => runtime.review(readFileSync(${JSON.stringify(archive)}), ${JSON.stringify(trust)});
  if (${windows}) {
    // Windows cannot yet verify the private plugin directory, so admission stops
    // after signature validation and before creating an activation receipt.
    assert.throws(reviewArchive, { message: "Plugin directory must be private and owned by this user." });
    assert.equal(runtime.tools().length, 0);
    assert.equal(runtime.contributions().length, 0);
    assert.equal(calls.length, 0);
    console.log(${JSON.stringify(refusalMarker)});
  } else if (${restricted}) {
    const review = reviewArchive();
    if (runtime.tools().length) throw Error('Premature activation');
    await assert.rejects(runtime.load(review.id, review.digest), {
      message: "Restricted plugin profiles require the verified macOS sandbox.",
    });
    assert.equal(runtime.tools().length, 0);
    assert.equal(runtime.contributions().length, 0);
    assert.equal(calls.length, 0);
    console.log(${JSON.stringify(refusalMarker)});
  } else {
    const review = reviewArchive();
    if (runtime.tools().length) throw Error('Premature activation');
    await runtime.load(review.id,review.digest);const tool=runtime.tools()[0],context={sessionId:'ses_01arz3ndektsv4rrffq69g5fav',turnId:'trn_01arz3ndektsv4rrffq69g5fav',callId:'tc_fixture',idempotencyKey:'fixture',signal:new AbortController().signal};
    const isolated=await tool.run({},context),written=await tool.run({mode:'write',path:'allowed/result.txt'},context),denied=await tool.run({mode:'write',path:'denied.txt'},context),secret=await tool.run({mode:'secret'},context);await runtime.unload(review.pluginId);const sdkReview=runtime.review(readFileSync(${JSON.stringify(modernArchive)}),${JSON.stringify(trust)});await runtime.load(sdkReview.id,sdkReview.digest);const sdk=[];for(const item of runtime.contributions()){const result=await item.run(item.kind==='provider'?{modelId:'fixture',options:{prompt:[]}}:{fixture:true},context);sdk.push({kind:item.kind,output:result.output,isError:!!result.isError});}await runtime.unload(sdkReview.pluginId);console.log(JSON.stringify({sdk,isolated:JSON.parse(isolated.output),written:readFileSync(join(workspace,'allowed/result.txt'),'utf8'),edited:written.editedFiles,denied:denied.isError===true&&!existsSync(join(workspace,'denied.txt')),secret:secret.output,calls:calls.length,unloaded:runtime.tools().length===0}));
  }
} finally { await runtime.close(); }`);
    const result = await new Promise((resolve) => execFile(node, [driver], { env: environment, encoding: "utf8", timeout: 25000, maxBuffer: 1024 * 1024 }, (error, stdout) => resolve({ ok: !error, stdout })));
    if (restricted) {
      const refused = result.ok && result.stdout.trim() === refusalMarker;
      check(refused, `packaged ${platformName} refuses a signed${windows ? "" : ", reviewed"} plugin before evaluating its entry`);
      if (!refused) throw Error(`Packaged ${platformName} plugin refusal check failed.`);
      check(modelCalls() === before, "packaged plugin refusal makes zero provider calls");
      return;
    }
    check(result.ok, "packaged plugin host executes a fully signed, reviewed package under OS isolation"); if (!result.ok) throw Error("Packaged plugin host failed.");
    const evidence = JSON.parse(result.stdout);
    check(evidence.isolated.raw === false && evidence.isolated.child === false && evidence.isolated.ambient === null, "packaged worker cannot read raw workspace data, spawn children or inherit Core credentials");
    check(evidence.written === "packaged plugin edit" && evidence.edited.includes("allowed/result.txt") && evidence.denied && evidence.calls === 1, "packaged broker admits one scoped edit, retains host edit metadata and denies undeclared writes");
    check(evidence.sdk.map(item=>item.kind).join(",")==="tool,provider,hook,connector,context,usage"&&evidence.sdk.every(item=>!item.isError)&&evidence.sdk.find(item=>item.kind==="provider").output.includes("Local SDK reply"),"shipped isolated host executes all six contributions bundled from the public SDK sample");
    check(evidence.secret === "[REDACTED]" && evidence.unloaded && modelCalls() === before, "packaged named-secret output is redacted, unload closes the host and no external model endpoint is called");
  } finally { rmSync(root, { recursive: true, force: true }); }
}
