import { decisionFixture } from "../webview/support/decision-fixture.ts";

export async function verifyDecisions({ browser, themes, check, axe, openDecisions, openChat }) {
  for (const theme of Object.keys(themes)) {
    const context = await browser.newContext({ viewport: { width: 1000, height: 1000 } });
    try {
      const row = await decisionFixture({ workspaceHash: "fixture", sessionId: "ses_0000000000000000000000000a", turnId: "trn_00000000000000000000000001", messageId: "trn_00000000000000000000000001:1" });
      const setting = { point: "task_role", mode: "off", timeoutMs: 1000, revision: 0 };
      const point = { id: "task_role", title: "Task role", data: "Task description", fallback: "Use the configured role", threshold: 0.8, statistic: "confidence", stateCap: 8000, timeoutMs: 1000, shadowOnly: false };
      const metric = { point: "task_role", decisions: 1, predictedQuestions: 1, labeled: 0, correct: 0, accuracy: null, agreed: 0, agreement: 0, failed: 0, confidenceHistogram: Array.from({ length: 10 }, (_, i) => ({ from: i / 10, to: (i + 1) / 10, count: i === 8 ? 1 : 0 })), userLabeled: 0, outcomeLabeled: 0, eligibleLabels: 0 };
      const answer = (route, request) => {
        if (route === "getDecisionSettings") return { ok: true, value: { points: [point], settings: [setting] } };
        if (route === "getDecisionMetrics") return { ok: true, value: { points: [metric] } };
        if (route === "getDecisions") return { ok: true, value: { records: [row], nextCursor: null } };
        if (route === "putDecisionSettings") { const { expectedRevision, ...next } = request.body; Object.assign(setting, next, { revision: setting.revision + 1 }); return { ok: true, value: { setting } }; }
        if (route === "postDecisionFeedback") return { ok: true, value: { feedback: { questionId: "role", source: "user", verdict: request.body.verdict, correctLabel: null, revision: 1, atMs: 2 } } };
      };
      const host = await openDecisions(context, theme, answer), { page } = host;
      const form = page.getByRole("group", { name: "task_role settings" });
      await form.waitFor();
      await form.getByLabel("Mode", { exact: true }).selectOption("shadow");
      await form.getByRole("button", { name: "Save", exact: true }).focus(); await page.keyboard.press("Enter");
      await page.getByText("Revision 1", { exact: true }).waitFor();
      check(host.sent.some(message => message.type === "core.call" && message.route === "putDecisionSettings" && message.request.body.mode === "shadow" && message.request.body.expectedRevision === 0), `decisions (${theme}) save the exact point and revision with the keyboard`);
      await page.getByText("Decision details", { exact: false }).click();
      await page.getByRole("button", { name: "Wrong", exact: true }).focus(); await page.keyboard.press("Enter");
      await page.waitForFunction(() => document.querySelector('button[aria-pressed="true"]')?.textContent === "Wrong");
      check(host.sent.some(message => message.type === "core.call" && message.route === "postDecisionFeedback" && message.request.body.messageId === row.messageId && message.request.body.verdict === false && !("correctLabel" in message.request.body)), `decisions (${theme}) keep a wrong vote separate from an unknown class label`);
      const violations = await axe(page);
      check(violations.length === 0, `decisions (${theme}) have no axe violations${violations.length ? ": " + violations.join("; ") : ""}`);
      check(host.problems.length === 0, `decisions (${theme}) run under production CSP without browser errors`);
      const chat = await openChat(context, theme, answer);
      const strip = chat.page.locator(".message.assistant .decision-details");
      await strip.waitFor();
      check(await strip.count() === 1, `message decisions (${theme}) attach to the exact reply`);
      await strip.locator("summary").press("Enter");
      await strip.getByRole("button", { name: "Right", exact: true }).waitFor();
      const controls = chat.page.getByRole("group", { name: "While a turn runs" });
      const box = chat.page.locator("textarea.composer-input");
      const auto = controls.getByRole("button", { name: "Auto", exact: true });
      check(await controls.getByRole("button", { name: "Queue", exact: true }).getAttribute("aria-pressed") === "true", `chat (${theme}) starts in Queue while a turn runs`);
      for (const width of [1000, 360]) {
        await chat.page.setViewportSize({ width, height: 1000 });
        await auto.press("Enter");
        check(await auto.getAttribute("aria-pressed") === "true", `Auto (${theme}, ${width}px) is keyboard selectable`);
        await box.fill(`Update at ${width}px`);
        await box.press("Enter");
        await chat.page.waitForFunction(() => document.querySelector("textarea.composer-input")?.value === "");
        check(chat.sent.filter(message => message.type === "chat.send").at(-1)?.mode === "auto", `Enter submits Auto (${theme}, ${width}px)`);
        await box.fill("Queue explicitly");
        await box.press("Control+Enter");
        await chat.page.waitForFunction(() => document.querySelector("textarea.composer-input")?.value === "");
        check(chat.sent.filter(message => message.type === "chat.send").at(-1)?.mode === "queue", `Ctrl+Enter still queues (${theme}, ${width}px)`);
        const chatViolations = await axe(chat.page);
        check(chatViolations.length === 0, `Auto and message decisions (${theme}, ${width}px) have no axe violations${chatViolations.length ? ": " + chatViolations.join("; ") : ""}`);
        check(await chat.page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `Auto and message decisions (${theme}, ${width}px) have no page overflow`);
      }
      check(chat.problems.length === 0, `message decisions (${theme}) run without browser or CSP errors`);
    } finally { await context.close(); }
  }
}
