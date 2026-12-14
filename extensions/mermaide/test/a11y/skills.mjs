// Reviewed Skills runs as a production webview under panelHtml's CSP and real controls.
// SPDX-License-Identifier: Apache-2.0
import { skillsFixture, skillPlanFixture } from "../webview/support/skills-fixtures.ts";

export async function verifySkills({ browser, themes, check, axe, openSkills }) {
  for (const theme of Object.keys(themes)) {
    const context = await browser.newContext({ viewport: { width: 900, height: 900 }, reducedMotion: theme === "dark" ? "no-preference" : "reduce" });
    try {
      let latest = skillPlanFixture, prepared = 0, blocked = false;
      const host = await openSkills(context, theme, (route, request) => {
        if (route === "listSkills") return { ok: true, value: skillsFixture };
        if (route === "prepareSkillUpdate") {
          prepared++;
          const body = request.body;
          latest = { ...skillPlanFixture, id: `plan-live-${prepared}`, approvalHash: (prepared % 2 ? "a" : "b").repeat(64), operation: body.operation, skillKey: body.operation === "review" || body.operation === "revert" ? null : body.key ?? skillPlanFixture.skillKey, afterActivation: body.activation ?? skillPlanFixture.afterActivation, findings: blocked ? [{ ...skillPlanFixture.findings[0], severity: "block", message: "A risky shell command requires review." }] : skillPlanFixture.findings };
          return { ok: true, value: latest };
        }
        if (route === "getSkillUpdatePlan") return { ok: true, value: latest };
        if (route === "applySkillUpdate") return { ok: true, value: { applied: true, message: "Applied the exact reviewed plan.", planId: request.params.id, skillKey: latest.skillKey } };
        return undefined;
      });
      const { page, sent, problems } = host;
      const inventory = page.getByRole("region", { name: "Installed skills", exact: true });
      await page.getByRole("button", { name: "Review Example skill", exact: true }).waitFor();
      check((await inventory.textContent()).includes("Manual") && (await inventory.textContent()).includes("repository") && (await inventory.textContent()).includes("revision-1"), `Skills (${theme}) separates origin, revision and manual activation`);
      check((await page.locator("body").textContent()).includes("Workspace agent config is awaiting review") && (await page.locator("body").textContent()).includes("quarantined"), `Skills (${theme}) shows trust and external-change quarantine before enabling content`);
      check(!sent.some((message) => message.type === "core.call" && message.route === "applySkillUpdate"), `Skills (${theme}) does not install or trust anything on opening`);
      let violations = await axe(page);
      check(violations.length === 0, `Skills inventory (${theme}) has no axe violations${violations.length ? `: ${violations.join("; ")}` : ""}`);
      await page.getByRole("button", { name: "Review Example skill", exact: true }).focus(); await page.keyboard.press("Enter");
      const prepare = page.getByRole("button", { name: "Prepare review plan", exact: true });
      await prepare.focus(); await page.keyboard.press("Enter");
      const review = page.getByRole("region", { name: "Reviewed plan", exact: true });
      await review.waitFor();
      const reviewText = await review.textContent();
      check(["revision-2", "Keep manually maintained instructions.", "Reviewed replacement instructions.", "AskQuestion", "Optional audit unavailable.", "a".repeat(64), "b".repeat(64), "/user/skills/example"].every((value) => reviewText.includes(value)), `Skills (${theme}) exposes exact review data before approval`);
      const apply = page.getByRole("button", { name: "Apply reviewed plan", exact: true });
      check(await apply.isDisabled(), `Skills (${theme}) requires explicit approval of the prepared plan`);
      await page.getByLabel("I reviewed this exact plan", { exact: true }).check();
      await page.getByRole("button", { name: "Refresh reviewed plan", exact: true }).click();
      await review.waitFor();
      check(await apply.isDisabled(), `Skills (${theme}) drops approval when reloading a plan`);
      await page.getByLabel("Replace manually maintained content", { exact: true }).check();
      check(await review.count() === 0, `Skills (${theme}) discards the old plan before resolving manual-content replacement`);
      blocked = true;
      await prepare.click(); await review.waitFor();
      await page.getByLabel("I reviewed this exact plan", { exact: true }).check();
      check(await apply.isDisabled(), `Skills (${theme}) keeps block findings disabled without an explicit override`);
      await page.getByLabel("Override blocking findings for this plan", { exact: true }).check();
      check(await apply.isDisabled(), `Skills (${theme}) requires an override reason`);
      await page.getByLabel("Override reason", { exact: true }).fill("I reviewed the exact command and accept this change.");
      violations = await axe(page);
      check(violations.length === 0, `Skills plan and block override (${theme}) have no axe violations${violations.length ? `: ${violations.join("; ")}` : ""}`);
      const id = latest.id, hash = latest.approvalHash;
      await apply.focus(); await page.keyboard.press("Enter");
      await page.getByText("Applied the exact reviewed plan.", { exact: true }).waitFor();
      const applied = sent.filter((message) => message.type === "core.call" && message.route === "applySkillUpdate").at(-1);
      check(applied?.request.params.id === id && applied.request.body.approvalHash === hash && applied.request.body.reviewed === true && applied.request.body.overrideBlocks === true && applied.request.body.reason.length > 0, `Skills (${theme}) applies only the exact plan with explicit decisions through the host grant`);
      blocked = false;
      await page.getByRole("button", { name: "Review config .mermaide/steering/rules.md", exact: true }).click(); await review.waitFor();
      const config = sent.filter((message) => message.type === "core.call" && message.route === "prepareSkillUpdate").at(-1)?.request.body;
      check(config?.operation === "review" && config.reviewId === "review-1", `Skills (${theme}) routes first-trust and quarantine review through a frozen plan`);
      check(sent.filter((message) => message.type === "core.call" && message.route === "applySkillUpdate").length === 1, `Skills (${theme}) never automatically approves a config review`);
      check(problems.length === 0, `Skills (${theme}) runs without browser errors or CSP violations${problems.length ? `: ${problems.slice(0, 5).join("; ")}` : ""}`);
      if (theme === "dark") { await page.setViewportSize({ width: 360, height: 800 }); check(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), "Skills review keeps file diffs and hashes inside a 360px viewport"); }
    } finally { await context.close(); }
  }
}
