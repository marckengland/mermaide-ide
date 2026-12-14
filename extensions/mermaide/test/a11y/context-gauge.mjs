// Context gauge checks drive the production chat bundle and CSP with its real host channel.
// SPDX-License-Identifier: Apache-2.0
const first = "ses_0000000000000000000000000a";
const context = (sessionId, budget) => ({
  sessionId, turnId: null, step: 1, estimate: "approx", at: "2026-11-02T00:00:00.000Z", problems: [],
  sections: [
    { id: "steering", slot: "steering-always", label: "Instructions", source: "excluded-source-name", stable: true, tokens: 1000 },
    { id: "agents", slot: "agents-md", label: "AGENTS.md", source: null, stable: true, tokens: 200 },
    { id: "memory", slot: "memory", label: "Memory", source: null, stable: true, tokens: 300 },
    { id: "skills", slot: "skill-index", label: "Skills", source: null, stable: true, tokens: 400 },
  ],
  memory:{enabled:true,usedBytes:1000,limitBytes:8192,entries:2},
  totals: { stable: 1900, turn: 0, total: 1900 }, budget,
});
const baseBudget = { model: "anthropic/claude-sonnet-4-5", inputTokens: 20000, window: 100000, expectedOutputTokens: 10000, thresholdTokens: 85000, providerInputTokens: 19500 };

export async function verifyContextGauge({ browser, themes, check, axe, openChat }) {
  for (const theme of Object.keys(themes)) {
    const browserContext = await browser.newContext({ viewport: { width: 900, height: 900 }, reducedMotion: theme === "dark" ? "no-preference" : "reduce" });
    try {
      let budget = baseBudget;
      const host = await openChat(browserContext, theme, (route, request) => route === "getPromptContext" ? { ok: true, value: context(request.params.id, budget) } : undefined);
      const { page } = host;
      const summary = page.locator(".context-gauge summary");
      await summary.filter({ hasText: "20%" }).waitFor({ timeout: 3000 });
      await summary.click();check((await page.locator(".context-gauge").textContent()).includes("1,000 / 8,192 bytes; 2 entries"),`chat context gauge (${theme}) reports the actual memory byte budget`);await summary.click();
      check((await summary.textContent()).includes("20%") && (await summary.textContent()).includes("20,000"), `chat context gauge (${theme}) renders whole-request usage in its header`);
      await summary.focus(); await page.keyboard.press("Enter");
      await page.getByRole("table", { name: "System prompt overhead (approx. tokens)", exact: true }).waitFor();
      const text = await page.locator(".context-gauge").textContent();
      check(["Steering", "AGENTS.md", "Memory", "Skill descriptions", "1,000", "200", "300", "400", "1,900", "10,000", "85,000", "19,500"].every((value) => text.includes(value)) && !text.includes("excluded-source-name"), `chat context gauge (${theme}) exposes approximate overhead and output reserve without source contents`);
      let violations = await axe(page);
      check(violations.length === 0, `expanded context gauge (${theme}) has no axe violations${violations.length ? `: ${violations.join("; ")}` : ""}`);
      check(await page.getByRole("meter", { name: "Estimated input tokens against model context window", exact: true }).count() === 1, `chat context gauge (${theme}) has a named native meter`);
      await summary.focus(); await page.keyboard.press("Escape");
      check(!(await page.locator(".context-gauge").evaluate((node) => node.open)), `chat context gauge (${theme}) closes on Escape`);
      await summary.press("Enter");
      await page.getByRole("table", { name: "System prompt overhead (approx. tokens)", exact: true }).waitFor();
      await summary.focus(); await page.keyboard.press("Tab");
      check(!(await page.locator(".context-gauge").evaluate((node) => node.open)), `chat context gauge (${theme}) closes when focus leaves, so it cannot cover another focused control`);
      await summary.click();
      budget = { ...baseBudget, inputTokens: 80000 };
      await host.post({ type: "core.event", event: { seq: 100, schemaVersion: 1, type: "session.context", at: "2026-11-02T00:00:00.000Z", data: { sessionId: first } } });
      await page.getByText("Compaction threshold reached", { exact: true }).waitFor();
      check((await summary.textContent()).includes("80%"), `chat context gauge (${theme}) refreshes when the request is assembled and includes reserved output at its threshold`);
      budget = { ...baseBudget, window: null, thresholdTokens: null };
      await host.post({ type: "core.event", event: { seq: 101, schemaVersion: 1, type: "session.context", at: "2026-11-02T00:00:00.000Z", data: { sessionId: first } } });
      await summary.filter({ hasText: "window unavailable" }).waitFor();
      check((await page.getByRole("meter", { name: "Estimated input tokens against model context window", exact: true }).count()) === 0 && !(await summary.textContent()).includes("%"), `chat context gauge (${theme}) explicitly handles an unknown window`);
      violations = await axe(page);
      check(violations.length === 0, `context gauge with unknown window (${theme}) has no axe violations${violations.length ? `: ${violations.join("; ")}` : ""}`);
      check(host.problems.length === 0, `chat context gauge (${theme}) runs without errors or CSP violations${host.problems.length ? `: ${host.problems.slice(0, 5).join("; ")}` : ""}`);
      if (theme === "dark") {
        await page.setViewportSize({ width: 360, height: 800 });
        check(await page.evaluate(() => { const box = document.querySelector(".context-gauge-details")?.getBoundingClientRect(); return box && box.left >= 0 && box.right <= innerWidth; }), "expanded context gauge stays inside a 360px chat sidebar");
      }
    } finally { await browserContext.close(); }
  }
}
