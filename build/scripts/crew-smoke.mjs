import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import { createClient, CrewSettings, CrewStatus, BoardSnapshot } from "@mermaide/protocol";
import { readRunFile, runFilePath, workspaceHash } from "../../core/packages/cli/src/runfile.ts";
import { requestAttachCredentials } from "../../core/packages/cli/src/attach-broker.ts";

/** Packaged board, native dispatch confirmation and a local fake Gateway. No model or real Crew. */
export async function verifyCrew({ workbench, workspace, dataDir, check, waitFor, runCommand, connectWebview, mouseClick, modelCalls }) {
  const before = modelCalls(), secretRef = "crew:" + randomUUID(), prompt = "PACKAGED_CREW_EXPLICIT_TEXT";
  let version = "0.13.0", posts = 0, sent = null, panel, original, client;
  const gateway = createServer(async (request, response) => {
    let text = ""; for await (const chunk of request) text += chunk;
    const body = text ? JSON.parse(text) : null, path = new URL(request.url, "http://localhost").pathname;
    if (request.method === "POST") posts++;
    if (path === "/api/chat") sent = body;
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify(path === "/api/version" ? { version } : path === "/api/chat/slots" ? request.method === "POST" ? { key: body.name, running: false } : [{ key: "packaged-session", title: "Packaged Crew session", running: true, messages: ["PRIVATE_CREW_HISTORY"] }] : path === "/api/crons" ? { jobs: [{ id: "packaged-job", name: "Packaged Crew schedule", enabled: true, schedule: "hourly", last_status: "ok", message: "PRIVATE_CREW_JOB" }] } : { ok: true, slot: body.slot }));
  });
  await new Promise(resolve => gateway.listen(0, "127.0.0.1", resolve));
  const baseURL = `http://127.0.0.1:${gateway.address().port}`;
  const read = async (route, input = {}) => { const result = await client.call(route, input); if (!result.ok) throw new Error(`Packaged Crew ${route} failed.`); return result.value; };
  try {
    const run = readRunFile(runFilePath(dataDir, workspaceHash(workspace))); if (!run) throw new Error("No packaged owning Core.");
    const attachment = await requestAttachCredentials({ dataDir, run }); client = createClient({ baseUrl: `http://127.0.0.1:${attachment.run.port}`, token: attachment.token });
    original = CrewSettings.parse(await read("getCrewSettings"));
    const native = BoardSnapshot.parse(await read("getBoard")).cards.filter(card => card.source.kind !== "crew");
    await read("putSecret", { params: { name: secretRef }, body: { value: "packaged.crew.cookie" } });
    await read("putCrewSettings", { body: { ...original, enabled: true, baseURL, credentialRef: secretRef, disclose: true } });
    check(CrewStatus.parse(await read("refreshCrew", { body: {} })).mode === "api", "packaged Crew authenticates its explicitly configured local Gateway");
    await runCommand(workbench, "Mermaide: Open Task Board");
    panel = await waitFor(() => connectWebview(workbench.port, "Mermaide Task Board"), 15000); if (!panel) throw new Error("Packaged Crew board unavailable.");
    const inventory = await waitFor(() => panel.evaluate(`(() => {const cards=[...document.querySelectorAll('.board-card')];return cards.some(card=>card.textContent.includes('Packaged Crew session'))&&cards.some(card=>card.textContent.includes('Packaged Crew schedule'));})()`), 15000);
    check(Boolean(inventory), "packaged board shows Crew sessions and scheduled jobs"); if (!inventory) throw new Error("Packaged Crew inventory unavailable.");
    check(await panel.evaluate(`(() => {const cards=[...document.querySelectorAll('.board-card')].filter(card=>card.textContent.includes('Packaged Crew'));return cards.length===2&&cards.every(card=>card.textContent.includes('Unknown; usage unavailable')&&[...card.querySelectorAll('button')].every(button=>button.textContent.trim()==='Open'))&&!document.body.textContent.includes('PRIVATE_CREW');})()`), "packaged Crew keeps costs unknown, hides private content and offers no native worktree actions");
    const combined = BoardSnapshot.parse(await read("getBoard"));
    check(native.every(card => combined.cards.some(current => current.id === card.id && current.source.kind !== "crew")), "packaged Crew preserves every native board card");
    const dispatch = await waitFor(() => panel.evaluate("(() => {const button=[...document.querySelectorAll('button')].find(node=>node.textContent.trim()==='Dispatch to Crew');if(!button||button.disabled)return false;button.click();return true;})()"), 15000); if (!dispatch) throw new Error("Packaged Crew dispatch action unavailable.");
    const inputReady = await waitFor(() => workbench.evaluate("(() => {const root=document.querySelector('.quick-input-widget');return Boolean(root?.offsetParent&&root.textContent.includes('Dispatch work to Crew')&&document.activeElement?.matches('.quick-input-widget input'));})()"), 15000); if (!inputReady) throw new Error("Crew native prompt did not receive focus.");
    await workbench.call("Input.insertText", { text: prompt });
    for (const type of ["keyDown", "keyUp"]) await workbench.call("Input.dispatchKeyEvent", { type, key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
    const confirm = "([...document.querySelectorAll('.monaco-dialog-box .monaco-button')].find(node=>node.offsetParent!==null&&node.textContent.trim()==='Dispatch to Crew')??null)";
    if (!await waitFor(() => workbench.evaluate(`Boolean(${confirm})`), 15000)) throw new Error("Crew confirmation dialog unavailable.");
    check(posts === 0 && await workbench.evaluate("document.querySelector('.monaco-dialog-box').textContent.includes('Crew owns execution, permissions and billing')"), "packaged Crew requires native confirmation before external work");
    if (!await mouseClick(workbench, confirm)) throw new Error("Could not confirm Crew dispatch.");
    check(Boolean(await waitFor(async () => posts === 2 && sent?.message === prompt, 15000)), "packaged Crew sends only the explicit prompt through one create and one dispatch POST");
    check(Boolean(await waitFor(() => panel.evaluate("(() => {const button=[...document.querySelectorAll('button')].find(node=>node.textContent.trim()==='Configure Crew');return Boolean(button&&!button.disabled);})()"), 15000)), "packaged Crew releases board controls after accepted dispatch");
    version = "0.14.0"; await read("refreshCrew", { body: {} });
    check(Boolean(await waitFor(() => panel.evaluate("document.body.textContent.includes('Dashboard links remain available')&&![...document.querySelectorAll('button')].some(node=>node.textContent.trim()==='Dispatch to Crew')&&!document.body.textContent.includes('Packaged Crew session')"), 15000)), "packaged Crew hides stale inventory and dispatch on an unsupported version while retaining dashboard access");
    check(posts === 2 && modelCalls() === before, "packaged Crew verification repeats no dispatch and makes zero provider calls");
  } finally {
    panel?.close();
    if (client && original) { const current = CrewSettings.parse(await read("getCrewSettings")); await read("putCrewSettings", { body: { ...original, revision: current.revision, disclose: true } }); await read("deleteSecret", { params: { name: secretRef } }); }
    await new Promise(resolve => gateway.close(resolve));
  }
}
