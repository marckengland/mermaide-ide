const names = ["spec", "plan", "bugfix", "compact", "rewind", "new", "model", "agent", "goal", "context", "usage", "init", "review", "mcp", "export"];
const catalogue = { commands: names.map((name) => ({ name, description: `Description for ${name}`, source: "builtin", usage: `/${name}`, requiresSession: false })) };

/** Actual chat bundle, controls and CSP: registry discovery, keyboard completion and host-only invocation. */
export async function verifyCommands({ browser, themes, check, axe, openChat }) {
  for (const theme of Object.keys(themes)) {
    const context = await browser.newContext({ viewport: { width: 900, height: 900 } });
    try {
      const host = await openChat(context, theme, (route) => route === "listCommands" ? { ok: true, value: catalogue } : undefined);
      const { page } = host; const box = page.locator("textarea.composer-input");
      await box.fill("/"); const menu = page.getByRole("listbox", { name: "Commands", exact: true }); await menu.waitFor();
      check(await menu.getByRole("option").count() === 15 && (await menu.textContent()).includes("Built-in") && (await menu.textContent()).includes("Description for compact"), `commands (${theme}) expose the complete Core catalogue, descriptions and source badges`);
      await page.keyboard.press("ArrowUp");
      check((await menu.getByRole("option", { selected: true }).textContent()).includes("/export"), `commands (${theme}) wrap keyboard selection`);
      let violations = await axe(page); check(violations.length === 0, `command menu (${theme}) has no axe violations${violations.length ? `: ${violations.join("; ")}` : ""}`);
      await box.fill("/com"); await page.waitForFunction(() => document.querySelectorAll('[aria-label="Commands"] [role="option"]').length === 1); await page.keyboard.press("Tab");
      check(await box.inputValue() === "/compact " && !host.sent.some((message) => message.type === "chat.send"), `commands (${theme}) filter and complete without premature invocation`);
      host.commandReply = { kind: "output", text: "Window unavailable\n<script>window.badCommand=true</script>", format: "text" };
      await box.fill("/context "); await page.keyboard.press("Enter"); const output = page.getByRole("region", { name: "Command result", exact: true }); await output.waitFor();
      check((await output.textContent()).includes("Window unavailable") && await output.locator("script").count() === 0 && !(await page.evaluate(() => window.badCommand)), `commands (${theme}) show typed Core output as safe text`);
      host.failSend = true; await box.fill("/usage "); await page.keyboard.press("Enter"); await page.getByRole("alert").filter({ hasText: "The Core refused it." }).waitFor();
      check(await box.inputValue() === "/usage ", `commands (${theme}) retain a refused command draft`);
      await page.getByRole("button", { name: "Open in CLI", exact: true }).click(); await page.waitForTimeout(30);
      const opened = host.sent.find((message) => message.type === "chat.openInCli");
      check(typeof opened?.sessionId === "string" && Object.keys(opened).sort().join(",") === "id,sessionId,type", `commands (${theme}) request CLI handoff with only the persisted session ID`);
      check(!host.sent.some((message) => message.type === "core.call" && ["executeCommand", "executeGlobalCommand"].includes(message.route)), `commands (${theme}) keep mutating dispatch behind the host composer`);
      violations = await axe(page); check(violations.length === 0, `command output and refusal (${theme}) have no axe violations${violations.length ? `: ${violations.join("; ")}` : ""}`);
      check(host.problems.length === 0, `commands (${theme}) have no errors or CSP violations${host.problems.length ? `: ${host.problems.slice(0, 5).join("; ")}` : ""}`);
    } finally { await context.close(); }
  }
}
