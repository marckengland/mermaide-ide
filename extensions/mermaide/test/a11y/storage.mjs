export async function verifyStorage({ browser, themes, check, axe, openStorage }) {
  for (const theme of Object.keys(themes)) {
    const context = await browser.newContext({ viewport: { width: 1000, height: 1000 } });
    try {
      const categories = ["sessions", "telemetry", "snapshots", "tool_output", "code_graph", "docs_cache", "agents"];
      const retention = { version: 1, revision: 0, sessionsDays: 180, telemetryDays: null, snapshots: { count: 50, days: 7, maxBytes: 2147483648 }, toolOutputDays: 14, docsCacheDays: 90 };
      const usage = category => ({ category, status: "ready", bytes: 4096, logicalBytes: 12, knownBytes: 4096, files: 1, links: 0 });
      const summary = { categories: categories.map(usage), other: usage(null), complete: true, totalBytes: 32768, totalLogicalBytes: 96, allocation: "allocated-files" };
      const host = await openStorage(context, theme, (route, request) => {
        if (route === "getStorage") return { ok: true, value: { summary, retention } };
        if (route === "putRetention") { Object.assign(retention, request.body.patch, { revision: retention.revision + 1 }); return { ok: true, value: retention }; }
      });
      const { page } = host; await page.getByLabel("Session age in days").waitFor();
      check(await page.getByRole("button", { name: /^Clean / }).count() === 7, `storage (${theme}) exposes seven separate categories`);
      await page.getByLabel("Session age in days").fill("30"); await page.getByRole("button", { name: "Save retention", exact: true }).focus(); await page.keyboard.press("Enter");
      await page.getByRole("status").filter({ hasText: /saved/i }).waitFor();
      check(host.sent.some(message => message.type === "core.call" && message.route === "putRetention" && message.request.body.expectedRevision === 0 && message.request.body.patch.sessionsDays === 30), `storage (${theme}) saves exact limits and revision with the keyboard`);
      await page.getByRole("button", { name: "Clean sessions", exact: true }).focus(); await page.keyboard.press("Enter");
      check(host.sent.some(message => message.type === "command.run" && message.command === "mermaide.storage.clean.sessions"), `storage (${theme}) defers reviewed deletion to the native host`);
      const violations = await axe(page); check(violations.length === 0, `storage (${theme}) has no axe violations${violations.length ? ": " + violations.join("; ") : ""}`);
      check(host.problems.length === 0, `storage (${theme}) runs under production CSP without browser errors`);
    } finally { await context.close(); }
  }
}
