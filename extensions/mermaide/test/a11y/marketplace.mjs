export async function verifyMarketplace({ browser, themes, check, axe, openMarketplace }) {
 for (const theme of Object.keys(themes)) {
  const context = await browser.newContext({ viewport: { width: 1000, height: 1000 } });
  try {
   const item = { id: "package:acme/sample", source: "package", kind: "skill", publisher: "acme", name: "sample", version: "1.1.0", description: "Reviewed Marketplace helper.", verified: false, verifiedDomain: null, installCount: null, scan: "passed", license: "MIT", changelog: "Additional network capability.", capabilities: { network: ["api.example.com"] }, compatible: true, versions: ["1.1.0"], installed: null };
   const editor = { ...item, id: "editor:acme.sample", source: "editor", kind: "extension", scan: "unavailable", capabilities: null };
   let applied = 0;
   const answer = (route, request) => {
    if (route === "listMarketplace") return { ok: true, value: { items: [item, editor], nextOffset: null, registry: { sequence: 2, fresh: true, error: null }, editorError: null } };
    if (route === "prepareMarketplace") return { ok: true, value: { id: "a".repeat(48), digest: "b".repeat(64), archiveDigest: "c".repeat(64), target: item.id, source: "package", operation: request.body.operation, version: item.version, capabilities: item.capabilities, added: [{ kind: "network", value: "api.example.com" }], expiresAt: Date.now() + 300000, item, warning: null } };
    if (route === "applyMarketplace") { applied++; item.installed = { version: item.version, enabled: true, active: true, reason: null, updateAvailable: false }; return { ok: true, value: { applied: true, id: item.id, operation: "install", message: "Reviewed package installed.", native: null } }; }
   };
   const host = await openMarketplace(context, theme, answer), page = host.page;
   const result = page.getByRole("button", { name: "acme/sample · Mermaide package" }); await result.waitFor(); await result.focus(); await page.keyboard.press("Enter");
   await page.getByRole("button", { name: "Install", exact: true }).click(); await page.getByRole("heading", { name: "Review installation change" }).waitFor();
   check(applied === 0 && await page.getByRole("region", { name: "Review installation change" }).getByText("api.example.com", { exact: true }).count() > 0, `marketplace (${theme}) shows exact additional authority before any activation`);
   for (const width of [1000, 360]) { await page.setViewportSize({ width, height: 1100 }); const violations = await axe(page); check(violations.length === 0, `marketplace (${theme}, ${width}px) has no axe violations`, JSON.stringify(violations)); check(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `marketplace (${theme}, ${width}px) fits the viewport`); }
   await page.getByLabel("I reviewed this exact version and its authority").check(); const confirm = page.getByRole("button", { name: "Confirm change" }); await confirm.focus(); await page.keyboard.press("Enter"); await page.getByText("Reviewed package installed.", { exact: true }).waitFor();
   check(applied === 1, `marketplace (${theme}) consumes explicit keyboard confirmation once`); check(host.problems.length === 0, `marketplace (${theme}) runs under production CSP without browser errors`, host.problems.join("\n"));
  } finally { await context.close(); }
 }
}
