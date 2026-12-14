import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** Only fixture system prompts activate this branch in the shared loopback fake. */
export function customAgentReply(body) {
  if (typeof body === "string") { try { body = JSON.parse(body); } catch { return undefined; } }
  if (!body || !Array.isArray(body.messages)) return undefined;
  const messages = body.messages ?? [];
  const system = messages.filter(message => message.role === "system").map(message => String(message.content)).join("\n");
  if (system.includes("PACKAGED_CUSTOM_AGENT_CHILD_V1")) return { delta: { role: "assistant", content: JSON.stringify(messages).includes("PACKAGED_PARENT_PRIVATE_PROMPT") ? "ISOLATION FAILED" : "Packaged custom child summary." }, finish: "stop" };
  if (!system.includes("PACKAGED_CUSTOM_AGENT_PARENT_V1")) return undefined;
  const results = messages.filter(message => message.role === "tool");
  if (results.length) return { delta: { role: "assistant", content: JSON.stringify(results).includes("Packaged custom child summary.") ? "Packaged custom delegation complete." : "PACKAGED CHILD SUMMARY MISSING" }, finish: "stop" };
  return { delta: { role: "assistant", tool_calls: [{ index: 0, id: "packaged-custom-child", type: "function", function: { name: "task", arguments: JSON.stringify({ description: "Review fixture", prompt: "Return the isolated fixture report.", agent: "packaged-child" }) } }] }, finish: "tool_calls" };
}

let sequence = 0;
async function coreCall(panel, waitFor, route, request) {
  const id = `custom-agents-smoke-${++sequence}`;
  await panel.evaluate(`(() => { window.__customAgentReply=null; const listen=event=>{if(event.data?.type==="result"&&event.data.id===${JSON.stringify(id)}){window.__customAgentReply=event.data.result;window.removeEventListener("message",listen);}};window.addEventListener("message",listen); })()`);
  await panel.postMessage({ type: "core.call", id, route, request });
  return waitFor(() => panel.evaluate("window.__customAgentReply"), 10000);
}

/** Real review, picker, composer, delegation and agent switching in the packaged IDE. */
export async function verifyCustomAgents({ workbench, workspace, check, waitFor, runCommand, connectWebview, modelCalls }) {
  const folder = join(workspace, ".mermaide", "agents"); mkdirSync(folder, { recursive: true });
  for (const name of ["parent", "child"]) writeFileSync(join(folder, `packaged-${name}.md`), `---\nname: packaged-${name}\ndescription: Packaged custom ${name}\ntools: [read]\n---\nPACKAGED_CUSTOM_AGENT_${name.toUpperCase()}_V1\n`);
  await runCommand(workbench, "Mermaide: Review Agent Config");
  const config = await waitFor(() => connectWebview(workbench.port, "Mermaide Skills and Agent Config"), 30000);
  if (!config) throw new Error("The packaged custom agent review panel is unavailable.");
  try {
    const inventory = await coreCall(config, waitFor, "listSkills", {});
    if (!inventory?.ok) throw new Error("The custom agent fixture inventory could not load.");
    const reviews = inventory.value.reviews.filter(review => review.kind === "agent" && ["agent:packaged-parent", "agent:packaged-child"].includes(review.id));
    check(reviews.length === 2 && reviews.every(review => review.status !== "approved"), "packaged custom agents await explicit review before loading");
    // A successful portable restore deliberately clears workspace trust. Review that
    // aggregate first; otherwise review only the two newly written owned fixtures.
    const reviewIds = inventory.value.workspaceTrusted ? reviews.map(review => review.reviewId) : ["workspace-trust"];
    for (const reviewId of reviewIds) {
      const prepared = await coreCall(config, waitFor, "prepareSkillUpdate", { body: { operation: "review", reviewId } });
      const plan = prepared?.ok ? prepared.value : undefined;
      if (!plan?.canApply || plan.conflicts.length || plan.findings.some(finding => finding.severity === "block")) throw new Error("The custom agent fixture needs a blocked-finding or conflict decision.");
      const applied = await coreCall(config, waitFor, "applySkillUpdate", { params: { id: plan.id }, body: { approvalHash: plan.approvalHash, reviewed: true } });
      if (!applied?.ok) throw new Error(`The reviewed custom agent ${reviewId} could not be applied: ${JSON.stringify(applied)}`);
    }
  } finally { config.close(); }
  await runCommand(workbench, "Mermaide: Focus on Chat View");
  const chat = await waitFor(() => connectWebview(workbench.port, "Chat"), 30000);
  if (!chat) throw new Error("The packaged custom agent chat is unavailable.");
  try {
    const send = async text => chat.evaluate(`(() => { const input=document.querySelector("textarea.composer-input");input.focus();Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,"value").set.call(input,${JSON.stringify(text)});input.dispatchEvent(new Event("input",{bubbles:true}));input.dispatchEvent(new KeyboardEvent("keydown",{key:"Enter",bubbles:true,cancelable:true})); })()`);
    const present = await waitFor(() => chat.evaluate('[...document.querySelectorAll(".composer-pickers vscode-option")].some(option=>option.textContent.trim()==="packaged-parent")'), 15000);
    check(present, "packaged custom agent approval refreshes the already-open composer picker");
    const prior = await chat.evaluate('document.querySelector(".session-tab[aria-selected=true]")?.id');
    await send("/new ");
    const selected = await waitFor(() => chat.evaluate(`(() => {const id=document.querySelector(".session-tab[aria-selected=true]")?.id;return id&&id!==${JSON.stringify(prior)}?id:null;})()`), 15000);
    if (!selected) throw new Error("The custom agent fixture did not create a fresh session.");
    await chat.evaluate('(() => {const picker=document.querySelector(".composer-pickers .picker:first-child vscode-single-select");picker.value="packaged-parent";picker.dispatchEvent(new Event("change",{bubbles:true}));})()');
    const before = modelCalls(); await send("PACKAGED_PARENT_PRIVATE_PROMPT");
    const finished = await waitFor(() => chat.evaluate('document.querySelector(".chat-body")?.textContent.includes("Packaged custom delegation complete.")'), 30000);
    check(finished && modelCalls() >= before + 3, "packaged custom parent and child run isolated model calls and return the final child summary");
    await send("/agent build");
    const switched = await waitFor(() => chat.evaluate('document.querySelector(".composer-pickers .picker:first-child vscode-single-select")?.value==="build"'), 10000);
    check(switched && await chat.evaluate(`document.querySelector(".session-tab[aria-selected=true]")?.id===${JSON.stringify(selected)}&&document.querySelector(".chat-body")?.textContent.includes("Packaged custom delegation complete.")`), "packaged agent switching retains the same session and conversation history");
  } finally { chat.close(); }
}
