// Built Spec Map checks use the production CSP, controls, and host message contract.
// SPDX-License-Identifier: Apache-2.0
import { existsSync, readFileSync } from "node:fs";
import { dirname, extname, join, normalize, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { panelHtml } from "../../src/webviews/html.ts";

const here = dirname(fileURLToPath(import.meta.url));
const dist = join(here, "..", "..", "dist", "webview");
const origin = "https://spec-map.webview.test";
const classes = { dark: "vscode-dark", light: "vscode-light", "high-contrast": "vscode-high-contrast", "high-contrast-light": "vscode-high-contrast-light" };
const contentTypes = { ".js": "text/javascript", ".css": "text/css", ".map": "application/json" };
const at = "2026-11-02T00:00:00.000Z";
const source = { file: ".kiro/specs/demo/tasks.md", line: 12, endLine: 13, sha256: "a".repeat(64) };
const node = (id, kind, label, state, reason) => ({ id, kind, label, state, reason, source, receipt: null, details: null });
const snapshot = {
  spec: "demo", root: ".kiro/specs", snapshotId: "f".repeat(64), generatedAt: at, omitted: { nodes: 17, edges: 9 },
  nodes: [
    node("criterion:3.10", "criterion", "3.10: Inspect traceability", "unverified", "No criterion claim"),
    node("design:map", "design", "Spec Map design", "unverified", "Declared coverage only"),
    node("task:5.9", "task", "5.9: Build map", "verified", "Current passing checks"),
    { ...node("evidence:receipt", "evidence", "Verification receipt", "verified", "Current passing checks"), source: null, receipt: { task: "5.9", startedAt: at }, details: { command: "npm run check", platform: "darwin arm64", at, outcome: "passed", evidenceId: "e".repeat(64), approvedInputs: { requirements: "b".repeat(64), design: null }, checkedInputs: { tasks: "c".repeat(64) }, sourceRevision: "abc123", sourceSha256: "d".repeat(64) } },
    node("task:5.10", "task", "5.10: No checks", "missing_checks", "No verification commands declared"),
    node("task:5.11", "task", "5.11: Skipped checks", "skipped", "Checks were skipped"),
    node("task:5.12", "task", "5.12: Failed checks", "failed", "Latest checks failed"),
    node("task:5.13", "task", "5.13: Stale checks", "stale", "Source changed since verification"),
  ],
  edges: [
    { id: "declared:5.9", from: "task:5.9", to: "criterion:3.10", kind: "declared", label: "Intended criterion coverage", source },
    { id: "checked:5.9", from: "task:5.9", to: "evidence:receipt", kind: "evidence", label: "Executed check", source: null },
  ],
};

async function openMap(context, theme, variables) {
  const page = await context.newPage();
  const problems = [];
  const sent = [];
  let excludedField = false;
  page.on("pageerror", (error) => problems.push(error.message));
  page.on("console", (message) => { if (message.type() === "error") problems.push(message.text()); });
  const post = (message) => page.evaluate((data) => window.postMessage(data, "*"), message);
  await page.exposeBinding("__specMapHost", async (_source, message) => {
    sent.push(message);
    if (message.type === "core.status.get") return post({ type: "core.status", state: { kind: "healthy", version: "test", protocol: 1, pid: 1 } });
    if (message.type === "core.call") {
      const result = message.route === "listSpecs" ? { ok: true, value: { specs: [{ id: "demo", root: ".kiro/specs", files: ["requirements.md", "design.md", "tasks.md"] }] } } : message.route === "getSpecMap" ? { ok: true, value: excludedField ? { ...snapshot, excludedSnippet: "excluded-private-source" } : snapshot } : { ok: false, error: { status: 404, code: "not_found", message: "Not in the Spec Map fixture." } };
      return post({ type: "result", id: message.id, result });
    }
    if (message.type === "specMap.open") return post({ type: "result", id: message.id, result: { ok: true, value: null } });
  });
  await page.addInitScript((vars) => {
    window.acquireVsCodeApi = () => ({ postMessage: (message) => window.__specMapHost(message), getState: () => undefined, setState: () => undefined });
    const apply = () => { for (const [name, value] of Object.entries(vars)) document.documentElement.style.setProperty(name, value); };
    if (document.documentElement) apply();
    else new MutationObserver((_records, observer) => { if (document.documentElement) { observer.disconnect(); apply(); } }).observe(document, { childList: true });
  }, { ...variables, "--vscode-font-family": "system-ui, sans-serif", "--vscode-font-size": "13px", "--vscode-editor-font-family": "monospace" });
  const html = panelHtml({ cspSource: origin, scriptUri: `${origin}/spec-map.js`, styleUri: `${origin}/spec-map.css`, nonce: "spec-map-harness-nonce-0123456789", title: "Spec Map", language: "en", l10n: {} }).replace("<body>", `<body class="${classes[theme]}" data-vscode-theme-kind="${classes[theme]}">`);
  await page.route(`${origin}/**`, (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === "/index.html") return route.fulfill({ contentType: "text/html", body: html });
    const file = normalize(join(dist, path));
    if (!file.startsWith(dist + sep) || !existsSync(file)) return route.fulfill({ status: 404, body: "" });
    return route.fulfill({ contentType: contentTypes[extname(file)] ?? "application/octet-stream", body: readFileSync(file) });
  });
  await page.goto(`${origin}/index.html`);
  return { page, problems, sent, setExcludedField(value) { excludedField = value; } };
}

export async function verifySpecMap({ browser, themes, check, axe }) {
  for (const [theme, variables] of Object.entries(themes)) {
    const context = await browser.newContext({ viewport: { width: 900, height: 900 }, reducedMotion: theme === "dark" ? "no-preference" : "reduce" });
    try {
      const host = await openMap(context, theme, variables);
      const { page, problems, sent } = host;
      const graph = page.getByRole("region", { name: "Spec Map graph", exact: true });
      await graph.waitFor({ timeout: 20_000 });
      const graphNames = await graph.getByRole("button").evaluateAll((nodes) => nodes.map((item) => item.getAttribute("aria-label")).sort());
      check(graphNames.length === snapshot.nodes.length + snapshot.edges.length, `Spec Map (${theme}) renders every admitted node and edge`);
      let violations = await axe(page);
      check(violations.length === 0, `Spec Map graph (${theme}) has no axe violations${violations.length ? `: ${violations.join("; ")}` : ""}`);
      check((await page.getByText("17 nodes and 9 edges omitted. Narrow the filters to inspect a smaller neighborhood.", { exact: true }).count()) === 1, `Spec Map (${theme}) discloses bounded omissions`);
      for (const label of ["Unverified", "Missing checks", "Skipped", "Failed", "Stale", "Verified"]) check((await page.locator("svg").textContent()).includes(label), `Spec Map (${theme}) names ${label} in text`);

      for (const [label, targetId, key] of [
        ["Open 3.10: Inspect traceability", "criterion:3.10", "Enter"],
        ["Open Declared coverage: Intended criterion coverage", "declared:5.9", "Space"],
        ["Open Executed evidence: Executed check", "checked:5.9", "Enter"],
        ["Open Verification receipt", "evidence:receipt", "Space"],
      ]) {
        await page.getByRole("button", { name: label, exact: true }).focus();
        await page.keyboard.press(key);
        await page.waitForFunction((name) => [...document.querySelectorAll('.spec-map [aria-pressed="true"][aria-label]')].some((item) => item.getAttribute("aria-label") === name), label);
        const opened = sent.filter((message) => message.type === "specMap.open").at(-1);
        check(opened?.targetId === targetId && opened.snapshotId === snapshot.snapshotId, `Spec Map (${theme}) opens ${targetId} with ${key} and current snapshot identity`);
        check(opened && Object.keys(opened).sort().join() === ["type", "id", "spec", "query", "snapshotId", "targetId"].sort().join(), `Spec Map (${theme}) sends only IDs and query for ${targetId}, without file paths or command text`);
      }
      const details = await page.getByRole("region", { name: "Selected item", exact: true }).textContent();
      check(["npm run check", "darwin arm64", "abc123", "b".repeat(64), "c".repeat(64), "d".repeat(64), "e".repeat(64)].every((value) => details.includes(value)), `Spec Map (${theme}) exposes receipt outcome and archived verification identity`);
      await page.getByRole("button", { name: "List view", exact: true }).click();
      const listNames = await page.locator('.spec-map-lists button').evaluateAll((nodes) => nodes.map((item) => item.getAttribute("aria-label")).sort());
      check(JSON.stringify(listNames) === JSON.stringify(graphNames), `Spec Map (${theme}) list exposes the same node and edge actions as the graph`);
      check((await page.getByRole("button", { name: "Open Verification receipt", exact: true }).getAttribute("aria-pressed")) === "true" && (await page.getByRole("region", { name: "Selected item", exact: true }).textContent()) === details, `Spec Map (${theme}) preserves selection and receipt details in the list`);
      violations = await axe(page);
      check(violations.length === 0, `Spec Map list (${theme}) has no axe violations${violations.length ? `: ${violations.join("; ")}` : ""}`);
      await page.getByRole("button", { name: "Open Declared coverage: Intended criterion coverage", exact: true }).focus();
      await page.keyboard.press("Enter");
      check(sent.filter((message) => message.type === "specMap.open").at(-1)?.targetId === "declared:5.9", `Spec Map (${theme}) list connections open by keyboard`);
      check((await page.getByRole("region", { name: "Selected item", exact: true }).textContent()).includes(".kiro/specs/demo/tasks.md, line 13"), `Spec Map (${theme}) shows the exact admitted source line`);
      await page.getByLabel("Criterion", { exact: true }).fill("3.10");
      await page.getByLabel("Task", { exact: true }).fill("5.9");
      await page.getByLabel("State", { exact: true }).selectOption("stale");
      const before = sent.filter((message) => message.type === "core.call" && message.route === "getSpecMap").length;
      await page.getByRole("button", { name: "Apply filters", exact: true }).click();
      await page.waitForFunction(() => document.querySelector('form input')?.value === "3.10");
      const query = sent.filter((message) => message.type === "core.call" && message.route === "getSpecMap").at(-1)?.request.query;
      check(sent.filter((message) => message.type === "core.call" && message.route === "getSpecMap").length > before && query?.criterion === "3.10" && query.task === "5.9" && query.state === "stale" && query.root === ".kiro/specs", `Spec Map (${theme}) applies criterion, task, and state through the real host channel`);
      if (theme === "dark") {
        await page.getByRole("button", { name: "Graph view", exact: true }).click();
        await graph.waitFor();
        await page.setViewportSize({ width: 360, height: 800 });
        check(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), "Spec Map at 360px keeps horizontal scrolling inside its graph");
      }
      host.setExcludedField(true);
      await page.getByRole("button", { name: "Refresh", exact: true }).click();
      await page.getByRole("alert").waitFor();
      check(!(await page.locator("body").textContent()).includes("excluded-private-source") && (await page.getByRole("region", { name: "Spec Map graph", exact: true }).count()) === 0 && (await page.getByRole("list", { name: "Spec Map nodes", exact: true }).count()) === 0, `Spec Map (${theme}) rejects unexpected excluded-content fields without showing their values or retaining verified results`);
      check(problems.length === 0, `Spec Map (${theme}) runs with production CSP and no browser errors${problems.length ? `: ${problems.slice(0, 5).join("; ")}` : ""}`);

    } finally { await context.close(); }
  }
}
