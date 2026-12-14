import { createServer } from "node:http";
import { readFileSync, writeFileSync } from "node:fs";
import { parse, stringify } from "yaml";
import { createClient, LocalRecommendations, LocalBenchmarkResult } from "@mermaide/protocol";
import { requestAttachCredentials } from "../../core/packages/cli/src/attach-broker.ts";
import { readRunFile, runFilePath, workspaceHash } from "../../core/packages/cli/src/runfile.ts";

/** Real packaged Core and native UI. The tiny local runtime is a fake, never a downloaded model. */
export async function verifyLocalModels({ workbench, workspace, dataDir, modelsFile, platform, check, waitFor, runCommand, mouseClick, modelCalls }) {
  const before = modelCalls(), original = readFileSync(modelsFile, "utf8"), seen = []; let generations = 0;
  const lease = new Date(Date.now() + 60000).toISOString();
  const server = createServer(async (req, res) => {
    let raw = ""; for await (const chunk of req) raw += chunk; seen.push(req.url);
    const send = body => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };
    if (req.url === "/api/ps") return send({ models: generations ? [{ name: "fixture:tiny", digest: "sha256:packaged-local-fixture", size: 8 * 1024 ** 2, size_vram: 0, context_length: 4096, expires_at: lease }] : [] });
    if (req.url === "/api/version") return send({ version: "fixture-1" });
    if (req.url === "/api/tags") return send({ models: [{ name: "fixture:tiny", digest: "sha256:packaged-local-fixture", size: 8 * 1024 ** 2 }] });
    if (req.url === "/api/show") return send({ details: { quantization_level: "Q4_K_M" }, model_info: { "general.architecture": "fixture" } });
    if (req.url === "/api/generate") { generations++; const input = JSON.parse(raw); if (input.model !== "fixture:tiny" || input.raw !== true || input.options.num_predict !== 64 || input.options.num_ctx !== 4096 || input.options.num_gpu !== 0 || !input.prompt.startsWith("Continue the sequence")) { res.writeHead(400); return res.end(); } return send({ done: true, eval_count: 64, eval_duration: 2e9, response: "local-output-must-not-be-stored" }); }
    res.writeHead(404); res.end();
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve)); const address = server.address(); if (!address || typeof address === "string") throw new Error("Local runtime fixture unavailable.");
  const run = readRunFile(runFilePath(dataDir, workspaceHash(workspace))); if (!run) throw new Error("No packaged owning Core.");
  const attached = await requestAttachCredentials({ dataDir, run }), client = createClient({ baseUrl: `http://127.0.0.1:${attached.run.port}`, token: attached.token });
  const request = { provider: "fixture-local", contextLength: 4096, backend: "cpu" };
  const call = async (route, request) => { const response = await client.call(route, request); if (!response.ok) throw new Error(response.error.message); return response.value; };
  const pick = async text => {
    const ready = await waitFor(() => workbench.evaluate("Boolean(document.activeElement?.matches('.quick-input-widget input')&&!document.querySelector('.quick-input-widget')?.inert)"), 15000); if (!ready) throw new Error("Local model picker did not receive focus: " + text);
    for (const type of ["keyDown", "keyUp"]) await workbench.call("Input.dispatchKeyEvent", { type, key: "a", code: "KeyA", windowsVirtualKeyCode: 65, modifiers: platform === "darwin" ? 4 : 2 });
    await workbench.call("Input.insertText", { text });
    const row = `(() => {const root=document.querySelector('.quick-input-widget');if(!root||root.offsetParent===null||root.inert)return null;const rows=[...root.querySelectorAll('.monaco-list-row')].filter(node=>node.textContent.includes(${JSON.stringify(text)}));return rows.length===1?rows[0]:null;})()`;
    if (!await waitFor(() => workbench.evaluate(`Boolean(${row})`), 15000) || !await mouseClick(workbench, row)) throw new Error("Local model choice unavailable: " + text);
  };
  try {
    const config = parse(original); config.providers ??= {}; config.models ??= {};
    config.providers['fixture-local'] = { name: "Packaged Local Fixture", sdk: "ollama", local: true, api: `http://127.0.0.1:${address.port}/v1` };
    config.models['fixture-local/fixture:tiny'] = { displayName: "Packaged Local Fixture", local: true, contextWindow: 8192, localModel: { parametersBillions: 0.01, quantizations: [{ name: "Q4_K_M", weightBytes: 8 * 1024 ** 2, kvBytesPerToken: 16 }] } };
    writeFileSync(modelsFile, stringify(config));
    const inspected = LocalRecommendations.parse(await call("recommendLocalModels", { body: request }));
    check(inspected.recommendations.length === 1 && inspected.recommendations[0].installed && generations === 0 && modelCalls() === before, "packaged hardware/catalog inspection generates nothing and identifies the exact installed quantization");
    await runCommand(workbench, "Mermaide: Recommend Local Models"); await pick("Packaged Local Fixture");
    if (!await waitFor(() => workbench.evaluate("document.querySelector('.quick-input-title')?.textContent==='Local model context length'&&document.activeElement?.matches('.quick-input-widget input')"), 15000)) throw new Error("Local context input unavailable.");
    for (const type of ["keyDown", "keyUp"]) await workbench.call("Input.dispatchKeyEvent", { type, key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
    await pick("CPU"); await pick("Packaged Local Fixture · Q4_K_M");
    const preview = await waitFor(() => workbench.evaluate("[...document.querySelectorAll('.monaco-editor .view-lines')].some(node=>node.textContent.replace(/\\u00a0/g,' ').includes('Local model recommendations'))"), 15000);
    check(Boolean(preview) && generations === 0, "packaged recommendations open read-only details before any explicit calibration");
    if (inspected.recommendations[0].canBenchmark) {
      await pick("Run local calibration"); await pick("Use local compute for this calibration");
      const saved = await waitFor(async () => { const report = LocalRecommendations.parse(await call("recommendLocalModels", { body: request })); return generations === 1 && report.recommendations[0]?.speed.provenance === "measured_here"; }, 30000);
      check(Boolean(saved), "packaged explicit local calibration stores source-bound measured-here throughput");
    } else {
      await pick("Done");
      // Available host RAM can recover between inspection and this action. Make this
      // refusal fixture deterministically too large, then bind the request to that source.
      config.models['fixture-local/fixture:tiny'].localModel.quantizations[0].weightBytes = inspected.hardware.totalMemoryBytes * 2;
      writeFileSync(modelsFile, stringify(config));
      const constrained = LocalRecommendations.parse(await call("recommendLocalModels", { body: request }));
      check(constrained.recommendations[0]?.canBenchmark === false, "packaged refusal fixture exceeds the machine's total memory");
      const refused = await client.call("benchmarkLocalModel", { body: { ...request, modelId: "fixture-local/fixture:tiny", quantization: "Q4_K_M", sourceId: constrained.sourceId, consent: true } });
      check(!refused.ok && generations === 0, "packaged low-memory/unsupported hardware refuses calibration without generating");
    }
    check(modelCalls() === before && !seen.some(path => /pull|download/.test(path)), "packaged local recommendations and calibration make zero cloud-provider calls and never download a model");
  } finally { writeFileSync(modelsFile, original); server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
}
