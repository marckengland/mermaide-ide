import { mkdtempSync, mkdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { SessionId, TurnId } from "@mermaide/protocol";
import { Sandbox } from "@mermaide/sandbox";
import { PluginRuntime } from "../../src/plugins/runtime.ts";
import { signedPlugin } from "../plugins/fixture.ts";

it.skipIf(process.platform !== "darwin")("rechecks Marketplace admission when a retained plugin tool is invoked", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "marketplace-plugin-admission-"))), workspace = join(root, "workspace"); mkdirSync(workspace);
  let admitted = true;
  const runtime = new PluginRuntime({ root: join(root, "plugins"), workspace, sandbox: await Sandbox.detect({ detect: { env: {} } }), admitted: () => admitted, redact: text => text,
    broker: { prepare() { throw Error("No broker operation is expected"); }, async secret() { throw Error("No secret is expected"); }, async network() { return false; } } });
  try {
    const pkg = signedPlugin("export const tools=[{name:'echo',description:'Admission fixture',inputSchema:{type:'object'},async run(){return{output:'approved'}}}];");
    const review = runtime.review(pkg.bytes, pkg.trust); await runtime.load(review.id, review.digest);
    const tool = runtime.tools()[0]!, context = { sessionId: SessionId.parse("ses_01arz3ndektsv4rrffq69g5fav"), turnId: TurnId.parse("trn_01arz3ndektsv4rrffq69g5fav"), callId: "marketplace-guard", idempotencyKey: "marketplace-guard", signal: new AbortController().signal };
    expect(await tool.run({}, context)).toEqual({ output: "approved" });
    admitted = false;
    await expect(tool.run({}, context)).rejects.toThrow();
  } finally { await runtime.close(); rmSync(root, { recursive: true, force: true }); }
});

it.skipIf(process.platform !== "darwin")("admits signed connector and provider packages only for their declared contribution kind", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "marketplace-plugin-kinds-"))), workspace = join(root, "workspace"); mkdirSync(workspace);
  const runtime = new PluginRuntime({ root: join(root, "plugins"), workspace, sandbox: await Sandbox.detect({ detect: { env: {} } }), redact: text => text,
    broker: { prepare() { throw Error("No broker operation is expected"); }, async secret() { throw Error("No secret is expected"); }, async network() { return false; } } });
  try {
    for (const [type, kind] of [["connector", "connector"], ["model-provider", "provider"]] as const) {
      const pkg = signedPlugin(`export default {apiVersion:'1',contributions:[{kind:'${kind}',name:'sample',description:'Declared contribution',inputSchema:{type:'object'},async run(){return{output:'ok'}}}]};`, {}, "1.0.0", type);
      const review = runtime.review(pkg.bytes, pkg.trust); await runtime.load(review.id, review.digest);
      expect(runtime.contributions().map(item => item.kind)).toEqual([kind]); await runtime.unload(review.pluginId);
      const wrong = signedPlugin("export default {apiVersion:'1',contributions:[{kind:'tool',name:'sample',description:'Wrong contribution',inputSchema:{type:'object'},async run(){return{output:'bad'}}}]};", {}, "1.0.0", type);
      const denied = runtime.review(wrong.bytes, wrong.trust);
      await expect(runtime.load(denied.id, denied.digest)).rejects.toThrow(); expect(runtime.contributions()).toEqual([]);
    }
  } finally { await runtime.close(); rmSync(root, { recursive: true, force: true }); }
});
