// Built Usage and chat bundles, native keyboard controls, four themes and production CSP.
export async function verifyBudgets({ browser, themes, check, axe, openUsage, openChat }) {
  for (const theme of Object.keys(themes)) {
    const context = await browser.newContext({ viewport: { width: 1000, height: 1000 } });
    try {
      const limit = { id: "daily", scope: "day", scopeRef: null, workspaceHash: null, timezone: "UTC", limitUsd: 1, revision: 1, enabled: true, period: "2026-11-03", spentUsd: 0.2, reservedUsd: 0.3, unresolvedCalls: 1, breaches: 0 };
      const host = await openUsage(context, theme, (route, request) => {
        if (route === "getBudgets") return { ok: true, value: { limits: [limit] } };
        if (route === "listSessions") return { ok: true, value: { sessions: [] } };
        if (route === "listSpecs") return { ok: true, value: { specs: [] } };
        if (route === "putBudget") { const { period, spentUsd, reservedUsd, unresolvedCalls, breaches, ...configuration } = limit; return { ok: true, value: { limit: { ...configuration, ...request.body } } }; }
      });
      const { page } = host;
      await page.locator(".budget-controls summary").click();
      await page.getByRole("button", { name: "Edit", exact: true }).waitFor();
      check(await page.getByRole("columnheader", { name: "Known spend", exact: true }).count() === 1 && await page.getByRole("columnheader", { name: "Reserved", exact: true }).count() === 1, `budgets (${theme}) separate known charges, held funds and unresolved calls`);
      await page.getByLabel("Limit (USD)", { exact: true }).fill("0.5");
      await page.getByLabel("Calendar timezone", { exact: true }).fill("UTC");
      await page.waitForFunction(() => !document.querySelector(".budget-form button[type=submit]")?.disabled);
      await page.getByRole("button", { name: "Save budget", exact: true }).focus();
      await page.keyboard.press("Enter");
      await page.getByRole("status").filter({ hasText: "Budget saved" }).waitFor();
      check(host.sent.some(message => message.type === "core.call" && message.route === "putBudget" && message.request.body.scope === "day" && message.request.body.limitUsd === 0.5), `budgets (${theme}) save an explicit limit through the granted Core route with the keyboard`);
      let violations = await axe(page);
      check(violations.length === 0, `budget controls (${theme}) have no axe violations${violations.length ? ": " + violations.join("; ") : ""}`);
      check(host.problems.length === 0, `budget controls (${theme}) have no browser or CSP errors`);

      const card = { id: "att_00000000000000000000000000000004", sessionId: "ses_0000000000000000000000000a", turnId: null, status: "pending", summary: "A budget decision is needed.", allowText: true, answer: null, createdAt: "2026-11-03T04:00:00.000Z", resolvedAt: null, kind: "budget", options: ["raise", "allow_once", "cheaper", "stop"].map(id => ({ id, label: id })), detail: { budgetId: "daily", scope: "day", limitUsd: 1, spentUsd: 0.2, projectedUsd: null, reservedUsd: 0.3, reservationUsd: null, unresolvedCalls: 1, reason: "The call has an unknown price." } };
      card.detail.limits = [limit, { ...limit, id: "shared-month", scope: "month", period: "2026-11", revision: 4 }];
      const chat = await openChat(context, theme, card), panel = chat.page.locator(".attention-card.budget");
      await panel.waitFor();
      check((await panel.textContent()).includes("Unknown"), `budget attention (${theme}) does not turn an unknown quote into zero`);
      check(await panel.getByRole("list", { name: "Limits reviewed for this call" }).getByRole("listitem").count() === 2 && (await panel.textContent()).includes("shared-month") && (await panel.textContent()).includes("Revision 4"), `budget attention (${theme}) discloses both reviewed scopes and revisions`);
      await panel.getByLabel("New limit (USD)", { exact: true }).fill("2.5");
      await panel.getByRole("button", { name: "Raise the limit", exact: true }).focus();
      await chat.page.keyboard.press("Enter");
      await chat.page.waitForFunction(() => !document.querySelector(".attention-card.budget button")?.disabled);
      check(chat.sent.some(message => message.type === "chat.answerAttention" && message.attentionId === card.id && message.answer.optionId === "raise" && message.answer.text === "2.5"), `budget attention (${theme}) sends a numeric limit through the host attention path`);
      violations = await axe(chat.page);
      check(violations.length === 0, `budget attention (${theme}) has no axe violations${violations.length ? ": " + violations.join("; ") : ""}`);
      check(chat.problems.length === 0, `budget attention (${theme}) has no browser or CSP errors`);
    } finally { await context.close(); }
  }
}
