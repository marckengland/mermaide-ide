/** Task6.4: actual chat bundle under panelHtml CSP, native link keyboard semantics in every theme. */
export async function verifyEditorLinks({ browser, themes, check, axe, openChat }) {
  for (const theme of Object.keys(themes)) {
    const context = await browser.newContext({ viewport: { width: 900, height: 900 } });
    try {
      const host = await openChat(context, theme, "[Open source](src/main.ts#L2-L4) and [Open spec task](.mermaide/specs/editor/tasks.md#L7). [Unsafe](command:workbench.action.openSettings)");
      const { page } = host;
      const source = page.getByRole("link", { name: "Open source", exact: true });
      await source.waitFor(); await source.focus(); await page.keyboard.press("Enter");
      await page.waitForTimeout(30);
      check(host.sent.some((entry) => entry.type === "chat.openLink" && entry.href === "src/main.ts#L2-L4"), `editor links (${theme}) activate source ranges with Enter through the host`);
      const task = page.getByRole("link", { name: "Open spec task", exact: true }); await task.focus(); await page.keyboard.press("Enter");
      await page.waitForTimeout(30);
      check(host.sent.some((entry) => entry.type === "chat.openLink" && entry.href === ".mermaide/specs/editor/tasks.md#L7"), `editor links (${theme}) preserve spec task line targets`);
      check(!(await page.getByText("Unsafe", { exact: true }).getAttribute("href") ?? "").startsWith("command:"), `editor links (${theme}) cannot invoke arbitrary command URIs`);
      const violations = await axe(page); check(violations.length === 0, `editor links (${theme}) have no axe violations${violations.length ? `: ${violations.join("; ")}` : ""}`);
      check(host.problems.length === 0, `editor links (${theme}) have no errors or CSP violations${host.problems.length ? `: ${host.problems.slice(0, 5).join("; ")}` : ""}`);
    } finally { await context.close(); }
  }
}
