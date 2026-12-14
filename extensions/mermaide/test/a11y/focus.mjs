/** The built editor bundle under production CSP, in all four shipped themes. */
export async function verifyFocus({ browser, themes, check, axe, openFocus }) {
  const sessionId = "ses_0000000000000000000000000a";
  for (const theme of Object.keys(themes)) {
    const context = await browser.newContext({ viewport: { width: 1400, height: 1000 } });
    try {
      const items = ["document", "diagram", "code", "image"].map((kind, index) => ({ artifact: { id: "art_" + String(index + 1).repeat(32), sessionId, turnId: null, kind, title: `Saved ${kind}`, mediaType: { document: "text/markdown", diagram: "text/vnd.mermaid", code: "text/plain", image: "image/png" }[kind], language: kind === "code" ? "js" : null, bytes: 100, sha256: "a".repeat(64), createdAt: "2026-11-05T00:00:00.000Z" }, content: { document: '**Safe report**\n\n<script>window.__artifactExploit=true</script>\n\n[unsafe](javascript:alert(1)) ![remote](https://attacker.invalid/image.png)', diagram: "graph TD; A[Reviewed] --> B[Retained]", code: "<script>window.__artifactExploit=true</script>", image: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=" }[kind] }));
      const host = await openFocus(context, theme, (route, request) => {
        if (route === "listArtifacts") return { ok: true, value: { artifacts: items.map(item => item.artifact) } };
        if (route === "getArtifact") return { ok: true, value: items.find(item => item.artifact.id === request.params.artifact) };
        if (route === "listSpecs") return { ok: true, value: { specs: [] } };
        if (route === "listChanges") return { ok: true, value: { sessionId, turns: [] } };
      });
      const { page } = host;
      await page.getByRole("textbox", { name: "Message", exact: true }).fill("Focus retained draft");
      await host.post({ type: "focus.layout", active: true });
      await page.getByRole("navigation", { name: "Focus sessions" }).waitFor();
      for (const item of items) {
        await page.getByRole("button", { name: item.artifact.title, exact: true }).click();
        await page.getByRole("heading", { name: item.artifact.title, exact: true }).waitFor();
        if (item.artifact.kind === "diagram") await page.locator(".artifact-preview figure.mermaid img").waitFor();
        if (item.artifact.kind === "image") await page.waitForFunction(() => { const image = document.querySelector('.artifact-preview > img'); return image?.complete && image.naturalWidth === 1; });
        check(await page.evaluate(() => window.__artifactExploit === undefined && !document.querySelector('.artifact-preview a[href^="javascript:"]') && !document.querySelector('.artifact-preview img[src^="https:"]')), `Focus (${theme}) ${item.artifact.kind} preview stays inert and local`);
        const violations = await axe(page); check(violations.length === 0, `Focus (${theme}) ${item.artifact.kind} preview has no axe violations${violations.length ? ": " + violations.join("; ") : ""}`);
      }
      await page.getByRole("button", { name: "Collapse session rail" }).focus(); await page.keyboard.press("Enter");
      check(await page.getByRole("navigation", { name: "Focus sessions" }).count() === 0, `Focus (${theme}) rail collapses from the keyboard`);
      await page.setViewportSize({ width: 360, height: 900 });
      check(await page.evaluate(() => document.documentElement.scrollWidth <= 360), `Focus (${theme}) fits a 360px viewport`);
      const violations = await axe(page); check(violations.length === 0, `Focus (${theme}) narrow layout has no axe violations${violations.length ? ": " + violations.join("; ") : ""}`);
      await host.post({ type: "focus.layout", active: false });
      check(await page.getByRole("textbox", { name: "Message", exact: true }).inputValue() === "Focus retained draft", `Focus (${theme}) layout changes retain the mounted composer draft`);
      check(!host.sent.some(message => message.type === "chat.send"), `Focus (${theme}) navigation and previews make zero model requests`);
      check(host.problems.length === 0, `Focus (${theme}) has no production CSP errors${host.problems.length ? ": " + host.problems.slice(0, 3).join("; ") : ""}`);
    } finally { await context.close(); }
  }
}
