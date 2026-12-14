/** Packaged Usage controls and chat admission against the existing loopback fake provider. */
export async function verifyBudgets({ workbench, check, waitFor, runCommand, connectWebview, modelCalls }) {
  await runCommand(workbench, "Mermaide: Focus on Chat View");
  let chat = await waitFor(() => connectWebview(workbench.port, "Chat"), 30000);
  check(Boolean(chat), "packaged budgets can reach the completed goal's chat session"); if (!chat) return;
  const selected = await chat.evaluate('document.querySelector(".session-tab[aria-selected=true]")?.id ?? null');
  chat.close(); chat = undefined;
  const sessionId = selected?.replace(/^session-tab-/, "");
  check(Boolean(sessionId), "the packaged budget fixture has an owning session"); if (!sessionId) return;
  await runCommand(workbench, "Mermaide: Open Usage");
  const usage = await waitFor(() => connectWebview(workbench.port, "Mermaide Usage"), 30000);
  check(Boolean(usage), "packaged spending controls open through Usage"); if (!usage) return;
  let created;
  let sequence = 0;
  const call = async (route, request) => {
    const id = "budget-smoke-" + ++sequence;
    await usage.evaluate(`window.__budgetSmoke=null;window.addEventListener("message",event=>{if(event.data?.type==="result"&&event.data.id===${JSON.stringify(id)})window.__budgetSmoke=event.data.result;});`);
    await usage.postMessage({ type: "core.call", id, route, request });
    return waitFor(() => usage.evaluate("window.__budgetSmoke"), 10000);
  };
  try {
    await usage.evaluate('document.querySelector(".budget-controls summary")?.click()');
    check(Boolean(await waitFor(() => usage.evaluate('document.querySelector(".budget-form select") && !document.querySelector(".budget-form button[type=submit]")?.disabled ? true : null'), 15000)), "the packaged budget form loads through its narrow host grant");
    await usage.evaluate(`(() => { const form=document.querySelector(".budget-form"), scope=form.querySelector("select");scope.value="session";scope.dispatchEvent(new Event("change",{bubbles:true})); })()`);
    check(Boolean(await waitFor(() => usage.evaluate(`[...document.querySelectorAll(".budget-form select option")].some(option=>option.value===${JSON.stringify(sessionId)}) || null`), 10000)), "the packaged budget picker lists the owning session");
    await usage.evaluate(`(() => { const form=document.querySelector(".budget-form"), target=form.querySelectorAll("select")[1];target.value=${JSON.stringify(sessionId)};target.dispatchEvent(new Event("change",{bubbles:true}));const input=form.querySelector("input:not([type=checkbox])");Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,"value").set.call(input,"0");input.dispatchEvent(new Event("input",{bubbles:true})); })()`);
    await usage.evaluate('document.querySelector(".budget-form button[type=submit]").click()');
    check(Boolean(await waitFor(() => usage.evaluate('[...document.querySelectorAll(".budget-controls [role=status]")].some(node=>node.textContent.includes("Budget saved")) || null'), 15000)), "the packaged form persists an explicit zero-dollar session limit");
    const beforeReport = await call("getBudgets", {});
    created = beforeReport?.ok ? beforeReport.value.limits.find(limit => limit.scope === "session" && limit.scopeRef === sessionId) : undefined;
    check(Boolean(created?.enabled && created.limitUsd === 0), "the packaged budget API returns the saved limit and revision");
    if (!created) return;
    await runCommand(workbench, "Mermaide: Focus on Chat View");
    chat = await waitFor(() => connectWebview(workbench.port, "Chat"), 30000);
    if (!chat) { check(false, "packaged budget admission retains its chat surface"); return; }
    const before = modelCalls();
    await chat.evaluate('(() => { const input=document.querySelector("textarea.composer-input");input.focus();Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,"value").set.call(input,"Packaged budget smoke: reply without tools.");input.dispatchEvent(new Event("input",{bubbles:true}));input.dispatchEvent(new KeyboardEvent("keydown",{key:"Enter",bubbles:true,cancelable:true})); })()');
    const held = await waitFor(() => chat.evaluate('document.querySelector(".attention-card.budget")?.textContent ?? null'), 20000);
    check(Boolean(held) && modelCalls() === before, "the packaged Core pauses before sending an over-budget model request");
    await chat.evaluate('(() => { const card=document.querySelector(".attention-card.budget");[...card.querySelectorAll("button")].find(button=>button.textContent.trim()==="Allow this call")?.click(); })()');
    const finished = await waitFor(async () => modelCalls() > before && await chat.evaluate('(() => { const feed=document.querySelector("[role=feed]");return feed?.textContent.includes("Packaged budget smoke: reply without tools.") && [...feed.querySelectorAll("article")].at(-1)?.textContent.includes("Edited review/demo.txt.") && !document.querySelector(".attention-card.budget") ? true : null; })()'), 30000);
    check(Boolean(finished), "Allow this call resumes the packaged request through the existing approval path");
    const after = await call("getBudgets", {}), state = after?.ok ? after.value.limits.find(limit => limit.id === created.id) : undefined;
    check(Boolean(state && state.limitUsd === 0 && state.spentUsd > created.spentUsd && state.reservedUsd === 0), "the packaged ledger settles actual spend without raising the limit");
  } finally {
    if (created) {
      const current = await call("getBudgets", {});
      const limit = current?.ok ? current.value.limits.find(item => item.id === created.id) : undefined;
      if (limit) {
        const reset = await call("putBudget", { body: { id: limit.id, expectedRevision: limit.revision, scope: limit.scope, scopeRef: limit.scopeRef, limitUsd: limit.limitUsd, enabled: false } });
        check(Boolean(reset?.ok), "the isolated packaged budget fixture disables its own limit after verification");
      }
    }
    chat?.close(); usage.close();
  }
}
