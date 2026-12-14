/** Approved agent changes must reach an already open composer in every shipped theme. */
export async function verifyCustomAgentPicker({ browser, themes, check, axe, openChat }) {
  for (const theme of Object.keys(themes)) {
    const context = await browser.newContext({ viewport: { width: 900, height: 900 } });
    try {
      let approved = false;
      const host = await openChat(context, theme, route => route === "listAgents" ? { ok: true, value: { agents: [{ name: "build", description: "Build", builtIn: true, tools: "all" }, { name: "plan", description: "Plan", builtIn: true, tools: "read-only" }, ...(approved ? [{ name: "auditor", description: "Reviewed custom agent", builtIn: false, tools: "read-only" }] : [])] } } : undefined);
      const picker = host.page.locator('.composer-pickers .picker:first-child vscode-single-select');
      await picker.waitFor();
      await host.page.waitForFunction(() => [...document.querySelectorAll(".composer-pickers vscode-option")].some(option => option.textContent.trim() === "plan"));
      await host.page.waitForFunction(() => { const last=document.querySelector(".message-feed article:last-child");return last && Number(last.getAttribute("aria-setsize"))>0 && last.getAttribute("aria-posinset")===last.getAttribute("aria-setsize"); });
      const history = () => host.page.evaluate(() => { const last=document.querySelector(".message-feed article:last-child"); return [last?.getAttribute("data-key"),last?.getAttribute("aria-posinset"),last?.getAttribute("aria-setsize")].join(":"); });
      const originalHistory = await history();
      approved = true;
      await host.post({ type: "core.event", event: { seq: 700, schemaVersion: 1, type: "config.changed", at: new Date().toISOString(), data: {} } });
      const appeared = await host.page.waitForFunction(() => [...document.querySelectorAll('.composer-pickers vscode-option')].some(option => option.textContent.trim() === "auditor"), null, { timeout: 3000 }).then(() => true, () => false);
      check(appeared, `custom agents (${theme}) refresh the open picker after exact-content approval`);
      approved = false;
      await host.post({ type: "core.event", event: { seq: 701, schemaVersion: 1, type: "config.quarantined", at: new Date().toISOString(), data: {} } });
      const removed = await host.page.waitForFunction(() => ![...document.querySelectorAll('.composer-pickers vscode-option')].some(option => option.textContent.trim() === "auditor"), null, { timeout: 3000 }).then(() => true, () => false);
      check(removed && await history() === originalHistory, `custom agents (${theme}) remove quarantined choices without losing history`);
      check((await axe(host.page)).length === 0 && host.problems.length === 0, `custom agents (${theme}) retain accessible controls and emit no browser errors`);
    } finally { await context.close(); }
  }
}
