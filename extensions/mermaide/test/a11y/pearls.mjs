import { pearlInventoryFixture, pearlPlanFixture } from "../webview/support/pearl-fixtures.ts";

export async function verifyPearls({ browser, themes, check, axe, openSkills }) {
  for (const theme of Object.keys(themes)) {
    const context = await browser.newContext({ viewport: { width: 900, height: 900 }, reducedMotion: "reduce" });
    try {
      const host = await openSkills(context, theme, (route, request) => {
        if (route === "listSkills") return { ok: true, value: pearlInventoryFixture };
        if (route === "prepareSkillUpdate" || route === "getSkillUpdatePlan") return { ok: true, value: pearlPlanFixture };
        if (route === "applySkillUpdate") return { ok: true, value: { applied: true, planId: request.params.id, skillKey: pearlPlanFixture.skillKey, message: "Applied exact Pearl" } };
        return undefined;
      });
      const { page, sent, problems } = host;
      const button = page.getByRole("button", { name: "Review Pearl kit", exact: true }); await button.waitFor();
      check(!sent.some(message => message.type === "core.call" && message.route === "applySkillUpdate"), `Pearls (${theme}) inventory never applies or activates a bundle`);
      check(await page.locator("img").count() === 0, `Pearls (${theme}) treats bundle metadata as text`);
      let violations = await axe(page); check(violations.length === 0, `Pearls inventory (${theme}) has no axe violations${violations.length ? `: ${violations.join("; ")}` : ""}`);
      await button.focus(); await page.keyboard.press("Enter");
      const prepare = page.getByRole("button", { name: "Prepare review plan", exact: true }); await prepare.focus(); await page.keyboard.press("Enter");
      const review = page.getByRole("region", { name: "Reviewed plan", exact: true }); await review.waitFor();
      const text = await review.textContent(); check([".claude-plugin/plugin.json", "echo reviewed-hook", "local.echo", "0o700", "sandbox"].every(value => text.includes(value)), `Pearls (${theme}) exposes original format, commands, permissions, modes and launch configuration`);
      const apply = page.getByRole("button", { name: "Apply reviewed plan", exact: true }); check(await apply.isDisabled(), `Pearls (${theme}) requires exact-plan acknowledgement`);
      await page.getByLabel("I reviewed this exact plan", { exact: true }).check();
      violations = await axe(page); check(violations.length === 0, `Pearl review (${theme}) has no axe violations${violations.length ? `: ${violations.join("; ")}` : ""}`);
      await apply.focus(); await page.keyboard.press("Enter"); await page.getByText("Applied exact Pearl", { exact: true }).waitFor();
      const applied = sent.filter(message => message.type === "core.call" && message.route === "applySkillUpdate"); check(applied.length === 1 && applied[0].request.body.approvalHash === pearlPlanFixture.approvalHash, `Pearls (${theme}) applies the exact reviewed hash through the existing host grant`);
      check(problems.length === 0, `Pearls (${theme}) has no browser or CSP errors${problems.length ? `: ${problems.slice(0, 5).join("; ")}` : ""}`);
      await page.setViewportSize({ width: 360, height: 800 }); check(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `Pearls (${theme}) keeps command and permission previews within a narrow viewport`);
    } finally { await context.close(); }
  }
}
