/** Real built chat bundle, native bundle payload, English fallback and script-safe translation text. */
export async function verifyLocalization({ browser, themes, check, axe, openTranslated }) {
  for (const theme of Object.keys(themes)) {
    const context = await browser.newContext({ viewport: { width: 900, height: 900 } });
    try {
      const translated = 'Sources françaises </script><script>window.translationExecuted=true</script>';
      const host = await openTranslated(context, theme, { Sources: translated, 'Message composer': 'Rédiger un message', 'Ask Mermaide. Type # to add context': 'Demandez à Mermaide. # ajoute du contexte' });
      const { page } = host, region = page.getByRole('complementary', { name: translated, exact: true }); await region.waitFor();
      check(await page.locator('html').getAttribute('lang') === 'fr' && await page.getByRole('form', { name: 'Rédiger un message' }).count() === 1, `localization (${theme}) follows the display language in labels and the document`);
      check(await page.getByPlaceholder('Demandez à Mermaide. # ajoute du contexte').count() === 1 && await region.getByRole('link').count() === 1, `localization (${theme}) translates the actual composer and Sources bundle`);
      check(await page.evaluate(() => window.translationExecuted !== true) && await region.locator('script').count() === 0, `localization (${theme}) keeps script-like translations inert`);
      check((await axe(page)).length === 0 && host.problems.length === 0, `localization (${theme}) has no accessibility, browser or CSP errors`);
      const fallback = await openTranslated(context, theme, 'malformed bundle shape'); await fallback.page.getByRole('complementary', { name: 'Sources', exact: true }).waitFor();
      check(await fallback.page.getByPlaceholder('Ask Mermaide. Type # to add context').count() === 1, `localization (${theme}) falls back to English for a malformed bundle`);
    } finally { await context.close(); }
  }
}
