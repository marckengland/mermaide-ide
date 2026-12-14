/** Actual chat bundle and CSP in all four shipped themes. */
export async function verifyResearch({ browser, themes, check, axe, openChat }) {
  for (const theme of Object.keys(themes)) {
    const context = await browser.newContext({ viewport: { width: 900, height: 900 } });
    try {
      const host = await openChat(context, theme), { page } = host;
      const region = page.getByRole("complementary", { name: "Sources", exact: true }); await region.waitFor();
      const link = region.getByRole("link");
      check(await link.count() === 1 && await link.getAttribute("href") === "https://example.test/guide", `research (${theme}) shows one source per URL and preserves the exact HTTPS destination`);
      check((await region.textContent()).includes("<script>source title</script>") && await region.locator("script").count() === 0, `research (${theme}) renders untrusted source titles as text`);
      await link.focus(); check(await link.evaluate(node => node === document.activeElement), `research (${theme}) source links support keyboard focus`);
      const violations = await axe(page); check(violations.length === 0, `research sources (${theme}) have no axe violations${violations.length ? ": " + violations.join("; ") : ""}`);
      check(host.problems.length === 0, `research (${theme}) has no browser errors or CSP violations${host.problems.length ? ": " + host.problems.join("; ") : ""}`);
    } finally { await context.close(); }
  }
}
