export async function verifyCustomCommands({ browser, themes, check, axe, openChat }) {
  for (const theme of Object.keys(themes)) {
    const context = await browser.newContext({ viewport: { width: 900, height: 900 } });
    try {
      let approved = false;
      const builtin = { name: "new", description: "New session", source: "builtin", usage: "/new", requiresSession: false };
      const custom = { name: "explain", description: "Explain <code> safely", source: "workspace (claude)", usage: "/explain [arguments]", requiresSession: false };
      const host = await openChat(context, theme, route => route === "listCommands" ? { ok: true, value: { commands: [builtin, ...(approved ? [custom] : [])] } } : undefined);
      const { page } = host, box = page.locator("textarea.composer-input");
      await box.fill("/"); const menu = page.getByRole("listbox", { name: "Commands", exact: true }); await menu.waitFor();
      await page.waitForFunction(() => document.querySelectorAll('[aria-label="Commands"] [role="option"]').length === 1);
      approved = true; await host.post({ type: "core.event", event: { seq: 710, schemaVersion: 1, type: "config.changed", at: new Date().toISOString(), data: {} } });
      await page.waitForFunction(() => document.querySelectorAll('[aria-label="Commands"] [role="option"]').length === 2);
      check((await menu.textContent()).includes("workspace (claude)") && (await menu.textContent()).includes("Explain <code> safely") && await menu.locator("code").count() === 0, `custom commands (${theme}) refresh reviewed choices with source and escaped descriptions`);
      await box.fill("/ex"); await page.waitForFunction(() => document.querySelectorAll('[aria-label="Commands"] [role="option"]').length === 1); await page.keyboard.press("Tab");
      check(await box.inputValue() === "/explain ", `custom commands (${theme}) filter and complete with the keyboard`);
      host.commandReply = { kind: "output", text: "Custom command accepted", format: "text" };
      await box.fill("/explain $& literal"); await page.keyboard.press("Enter"); await page.getByRole("region", { name: "Command result", exact: true }).waitFor();
      check(host.sent.some(message => message.type === "chat.send" && message.text === "/explain $& literal") && !host.sent.some(message => message.type === "core.call" && ["executeCommand", "executeGlobalCommand"].includes(message.route)), `custom commands (${theme}) invoke through the host with literal arguments`);
      await box.fill("/"); await menu.waitFor();
      approved = false; await host.post({ type: "core.event", event: { seq: 711, schemaVersion: 1, type: "config.quarantined", at: new Date().toISOString(), data: {} } });
      const removed = await page.waitForFunction(() => document.querySelectorAll('[aria-label="Commands"] [role="option"]').length === 1, null, { timeout: 3000 }).then(() => true, () => false);
      check(removed && !(await menu.textContent()).includes("/explain"), `custom commands (${theme}) remove quarantined templates from the open menu`);
      check((await axe(page)).length === 0 && host.problems.length === 0, `custom commands (${theme}) preserve accessibility and emit no browser or CSP errors`);
    } finally { await context.close(); }
  }
}
