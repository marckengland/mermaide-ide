// Production chat bundle: goal state, keyboard Stop and existing command boundary.
export async function verifyGoals({ browser, themes, check, axe, openChat }) {
  for (const theme of Object.keys(themes)) {
    const context = await browser.newContext({ viewport: { width: 900, height: 900 } });
    try {
      const goal = { sessionId: "ses_0000000000000000000000000a", turnId: null, objective: "Finish the requested workspace task.", status: "running", turns: 1, reason: "Working toward the goal." };
      const host = await openChat(context, theme, (route) => route === "getSessionGoal" ? { ok: true, value: { goal } } : undefined);
      const { page } = host, region = page.getByRole("region", { name: "Session goal", exact: true });
      await region.waitFor();
      check((await region.textContent()).includes("1 / 30") && (await region.textContent()).includes(goal.objective), `goal (${theme}) shows runtime state and the existing turn limit`);
      let violations = await axe(page); check(violations.length === 0, `goal controls (${theme}) have no axe violations${violations.length ? `: ${violations.join("; ")}` : ""}`);
      host.commandReply = { kind: "output", format: "json", text: JSON.stringify({ ...goal, status: "stopped" }) };
      await region.getByRole("button", { name: "Stop goal", exact: true }).focus(); await page.keyboard.press("Enter");
      const deadline = Date.now() + 3000;
      while (!host.sent.some((message) => message.type === "chat.send" && message.text === "/goal stop") && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
      check(host.sent.some((message) => message.type === "chat.send" && message.text === "/goal stop" && message.sessionId === goal.sessionId), `goal (${theme}) stops through the host command path with the current session ID`);
      await host.post({ type: "core.event", event: { seq: 500, schemaVersion: 1, type: "session.goal", at: new Date().toISOString(), data: { ...goal, status: "stopped", reason: "Stopped by the user." } } });
      await region.getByText("Goal stopped", { exact: true }).waitFor();
      check(await region.getByRole("button", { name: "Stop goal", exact: true }).count() === 0, `goal (${theme}) removes Stop after the shared controller stops`);
      await host.post({ type: "core.event", event: { seq: 501, schemaVersion: 1, type: "session.goal", at: new Date().toISOString(), data: { ...goal, status: "met", reason: "Verification passed." } } });
      await region.getByText("Goal met", { exact: true }).waitFor();
      check(!host.sent.some((message) => message.type === "core.call" && ["executeCommand", "executeGlobalCommand"].includes(message.route)), `goal (${theme}) keeps direct mutation routes outside the webview grant`);
      violations = await axe(page); check(violations.length === 0, `completed goal (${theme}) has no axe violations${violations.length ? `: ${violations.join("; ")}` : ""}`);
      check(host.problems.length === 0, `goal (${theme}) runs under production CSP without browser errors`);
    } finally { await context.close(); }
  }
}
