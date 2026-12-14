import { readFileSync } from "node:fs";
import { join } from "node:path";

/** Real packaged chat and Core; all model calls stay on the existing loopback fake. */
export async function verifyGoals({ workbench, check, waitFor, runCommand, connectWebview, appRoot, modelCalls }) {
  const bundle = readFileSync(join(appRoot, "out/vs/workbench/workbench.desktop.main.js"), "utf8");
  check(bundle.includes("_mermaide.notifications.show") && bundle.includes("mermaide.notifications.enabled"), "the packaged workbench contains the bounded native notification bridge and opt-out check");
  await runCommand(workbench, "Mermaide: Focus on Chat View");
  const chat = await waitFor(() => connectWebview(workbench.port, "Chat"), 30000);
  check(Boolean(chat), "packaged goal controls can reach the chat sidebar"); if (!chat) return;
  try {
    const send = async (text) => chat.evaluate(`(() => { const input = document.querySelector("textarea.composer-input"); input.focus(); Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,"value").set.call(input,${JSON.stringify(text)}); input.dispatchEvent(new Event("input",{bubbles:true})); input.dispatchEvent(new KeyboardEvent("keydown",{key:"Enter",bubbles:true,cancelable:true})); })()`);
    const prior = await chat.evaluate('document.querySelector(".session-tab[aria-selected=true]")?.id ?? null');
    await send("/new ");
    const selected = await waitFor(() => chat.evaluate(`(() => { const id = document.querySelector(".session-tab[aria-selected=true]")?.id; return id && id !== ${JSON.stringify(prior)} ? id : null; })()`), 15000);
    check(Boolean(selected), "the packaged goal check starts in a fresh session"); if (!selected) return;
    const before = modelCalls();
    await send("/goal Packaged goal smoke: provide the verified fixture reply.");
    const met = await waitFor(() => chat.evaluate('document.querySelector(".goal-status")?.textContent.includes("Goal met") ? document.querySelector(".goal-status").textContent : null'), 30000);
    check(Boolean(met?.includes("Packaged goal verified.")) && modelCalls() >= before + 2, "packaged goal mode uses the primary model and shared verifier/evaluator, then shows verified completion");
    check(await chat.evaluate('!document.querySelector(".goal-status button")'), "the packaged goal Stop control leaves after verified completion");
    const id = selected.replace(/^session-tab-/, ""), requestId = "goals-smoke-status";
    await chat.evaluate(`window.__goalSmokeReply=null;window.addEventListener("message",event=>{if(event.data?.type==="result"&&event.data.id===${JSON.stringify(requestId)})window.__goalSmokeReply=event.data.result;});`);
    const calls = modelCalls();
    await chat.postMessage({ type: "core.call", id: requestId, route: "getSessionGoal", request: { params: { id } } });
    const result = await waitFor(() => chat.evaluate("window.__goalSmokeReply"), 10000);
    check(result?.ok && result.value.goal?.sessionId === id && result.value.goal?.status === "met" && result.value.goal?.turns === 1 && calls === modelCalls(), "the packaged read-only goal route retains ownership and makes no model call");
  } finally { chat.close(); }
}
