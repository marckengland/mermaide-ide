import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

let sequence = 0;
async function coreCall(panel, waitFor, route, request) {
  const id = `custom-commands-smoke-${++sequence}`;
  await panel.evaluate(`(() => { window.__customCommandReply=null; const listen=event=>{if(event.data?.type==="result"&&event.data.id===${JSON.stringify(id)}){window.__customCommandReply=event.data.result;window.removeEventListener("message",listen);}};window.addEventListener("message",listen); })()`);
  await panel.postMessage({ type: "core.call", id, route, request });
  return waitFor(() => panel.evaluate("window.__customCommandReply"), 10000);
}

export async function verifyCustomCommands({ workbench, workspace, check, waitFor, runCommand, connectWebview, modelCalls }) {
  const folder = join(workspace, ".mermaide", "commands"); mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, "packaged-explain.md"), "---\ndescription: Packaged template explanation\nagent: plan\nmodel: fake/model-1\n---\nPACKAGED_CUSTOM_COMMAND_V1 $ARGUMENTS\n");
  await runCommand(workbench, "Mermaide: Review Agent Config");
  const config = await waitFor(() => connectWebview(workbench.port, "Mermaide Skills and Agent Config"), 30000);
  if (!config) throw new Error("The packaged command review panel is unavailable.");
  try {
    const inventory = await coreCall(config, waitFor, "listSkills", {});
    if (!inventory?.ok) throw new Error("The command fixture inventory could not load.");
    const review = inventory.value.reviews.find(review => review.kind === "command" && review.id === "command:packaged-explain");
    check(review && review.status !== "approved", "packaged custom command awaits exact-content review");
    const prepared = await coreCall(config, waitFor, "prepareSkillUpdate", { body: { operation: "review", reviewId: inventory.value.workspaceTrusted ? review?.reviewId : "workspace-trust" } });
    const plan = prepared?.ok ? prepared.value : undefined;
    if (!plan?.canApply || plan.conflicts.length || plan.findings.some(finding => finding.severity === "block")) throw new Error("The command fixture requires a conflict or blocked-finding decision.");
    const applied = await coreCall(config, waitFor, "applySkillUpdate", { params: { id: plan.id }, body: { approvalHash: plan.approvalHash, reviewed: true } });
    if (!applied?.ok) throw new Error(`The reviewed command fixture could not apply: ${JSON.stringify(applied)}`);
  } finally { config.close(); }
  await runCommand(workbench, "Mermaide: Focus on Chat View");
  const chat = await waitFor(() => connectWebview(workbench.port, "Chat"), 30000);
  if (!chat) throw new Error("The packaged command chat is unavailable.");
  try {
    const input = async (text, send = false) => chat.evaluate(`(() => {const input=document.querySelector("textarea.composer-input");input.focus();Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,"value").set.call(input,${JSON.stringify(text)});input.dispatchEvent(new Event("input",{bubbles:true}));${send ? 'input.dispatchEvent(new KeyboardEvent("keydown",{key:"Enter",bubbles:true,cancelable:true}));' : ""}})()`);
    await input("/packaged-ex");
    const listed = await waitFor(() => chat.evaluate('document.querySelector("[aria-label=Commands]")?.textContent.includes("/packaged-explain")&&document.querySelector("[aria-label=Commands]")?.textContent.includes("workspace (mermaide)")'), 15000);
    check(listed, "packaged command approval refreshes the filterable menu with source provenance");
    const session = await chat.evaluate('document.querySelector(".session-tab[aria-selected=true]")?.id'), before = modelCalls();
    await input("/packaged-explain $& literal", true);
    const rendered = await waitFor(() => chat.evaluate('document.querySelector(".message-feed")?.textContent.includes("PACKAGED_CUSTOM_COMMAND_V1 $& literal")'), 15000);
    const called = await waitFor(async () => modelCalls() > before, 15000);
    const state = await chat.evaluate(`({selected:document.querySelector(".session-tab[aria-selected=true]")?.id,input:document.querySelector("textarea.composer-input")?.value,menu:document.querySelector("[aria-label=Commands]")?.textContent,alerts:[...document.querySelectorAll("[role=alert]")].map(node=>node.textContent),tail:document.querySelector(".message-feed")?.textContent.slice(-1000)})`);
    check(rendered && called && state.selected === session, `packaged custom command expands literal arguments and invokes Core in the same session (${JSON.stringify({rendered,called,before,after:modelCalls(),session,state})})`);
  } finally { chat.close(); }
}
