// Real production chat bundle, guarded Mermaid, and CSP. No model calls.
export const CHART_REPLY = `Requests rose from 10 on Monday to 30 on Wednesday.

| Day | Requests |
|---|---:|
| Mon | 10 |
| Tue | 20 |
| Wed | 30 |

\`\`\`mermaid
xychart-beta
  title "Requests by day"
  x-axis [Mon, Tue, Wed]
  y-axis "Requests (count)" 0 --> 30
  bar [10, 20, 30]
\`\`\``;

export async function verifyChatQuality({ browser, themes, check, axe, openChat }) {
  for (const theme of Object.keys(themes)) {
    for (const width of [1000, 360]) {
      const context = await browser.newContext({ viewport: { width, height: 1000 }, reducedMotion: "reduce" });
      try {
        const { page, problems } = await openChat(context, theme, CHART_REPLY);
        const image = page.locator('figure.mermaid img[alt="Mermaid diagram: xychart-beta"]');
        await image.waitFor({ timeout: 20000 });
        await page.waitForFunction(() => { const img = document.querySelector('figure.mermaid img'); return img?.complete && img.naturalWidth > 0; });
        check(await page.getByText("Requests rose from 10 on Monday to 30 on Wednesday.", { exact: true }).count() === 1, `chat chart (${theme}, ${width}px) includes its plain-text reading`);
        check(JSON.stringify(await page.locator('.markdown tbody td').allTextContents()) === JSON.stringify(["Mon", "10", "Tue", "20", "Wed", "30"]), `chat chart (${theme}, ${width}px) preserves every underlying value in its table`);
        const svg = await image.evaluate(node => decodeURIComponent(node.src.slice(node.src.indexOf(',') + 1)));
        check(svg.includes("Requests (count)") && svg.includes("Mon") && svg.includes("30"), `chat chart (${theme}, ${width}px) draws labeled axes and supplied data`);
        const fits = await image.evaluate(node => node.getBoundingClientRect().width <= node.closest('.markdown').getBoundingClientRect().width + 1);
        check(fits, `chat chart (${theme}, ${width}px) fits the chat width`);
        await page.getByRole('region', { name: 'Table', exact: true }).focus();
        check(await page.getByRole('region', { name: 'Table', exact: true }).evaluate(node => node === document.activeElement), `chat chart (${theme}, ${width}px) keeps the table keyboard-accessible`);
        check((await axe(page)).length === 0, `chat chart (${theme}, ${width}px) has no axe violations`);
        check(problems.length === 0, `chat chart (${theme}, ${width}px) has no runtime or CSP errors`);
      } finally { await context.close(); }
    }
  }
}
