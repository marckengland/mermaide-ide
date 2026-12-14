import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { chromium, type Browser, type Page } from "@playwright/test";
import { build } from "esbuild";
import { fileURLToPath } from "node:url";
import type { SpecMapSnapshot } from "@mermaide/protocol";
import { SpecMapView, type SpecMapViewProps } from "../../webview/spec-map/SpecMapView.tsx";

const source = { file: ".kiro/specs/demo/tasks.md", line: 2, endLine: 3, sha256: "a".repeat(64) };
const snapshot: SpecMapSnapshot = {
  spec: "demo", root: ".kiro/specs", snapshotId: "a".repeat(64), generatedAt: "2026-11-02T00:00:00.000Z", omitted: { nodes: 12, edges: 8 },
  nodes: [
    { id: "criterion:R3.10", kind: "criterion", label: "R3.10: Map navigation", state: "unverified", reason: "No criterion claim", source, receipt: null, details: null },
    { id: "task:5.9", kind: "task", label: "5.9: Build map", state: "verified", reason: "Current passing checks", source, receipt: null, details: null },
    { id: "evidence:5.9", kind: "evidence", label: "Check receipt", state: "verified", reason: "Current passing checks", source: null, receipt: { task: "5.9", startedAt: "2026-11-02T00:00:00.000Z" }, details: { command: "npm run check", platform: "darwin arm64", at: "2026-11-02T00:00:00.000Z", outcome: "passed", evidenceId: "e".repeat(64), approvedInputs: { requirements: "b".repeat(64), design: null }, checkedInputs: { tasks: "c".repeat(64) }, sourceRevision: "revision-123", sourceSha256: "d".repeat(64) } },
  ],
  edges: [
    { id: "declared:5.9", from: "task:5.9", to: "criterion:R3.10", kind: "declared", label: "Intended coverage", source },
    { id: "checked:5.9", from: "task:5.9", to: "evidence:5.9", kind: "evidence", label: "Executed check", source: null },
  ],
};
const props = (overrides: Partial<SpecMapViewProps> = {}): SpecMapViewProps => ({ snapshot, query: {}, onQuery: () => undefined, onOpen: () => undefined, onRefresh: () => undefined, loading: false, error: null, ...overrides });

describe("Spec Map rendering", () => {
  it("explains acceptance states, declared links and bounded omissions without relying on color", () => {
    const html = renderToStaticMarkup(<SpecMapView {...props()} />);
    expect(html).toContain("Unverified");
    expect(html).toContain("No criterion claim");
    expect(html).toContain("Verified");
    expect(html).toContain("Declared coverage");
    expect(html).toContain("Executed evidence");
    expect(html).toContain("12 nodes and 8 edges omitted");
    expect(html).not.toContain("style=");
    expect(html).not.toContain("href=");
  });

  it("names all nonpassing states and distinguishes loading, error, and empty results", () => {
    const states = ["unverified", "missing_checks", "skipped", "failed", "stale", "verified"] as const;
    const html = renderToStaticMarkup(<SpecMapView {...props({ snapshot: { ...snapshot, nodes: states.map((state, index) => ({ ...snapshot.nodes[0]!, id: String(index), state, reason: `Reason ${state}` })), edges: [] } })} />);
    for (const label of ["Unverified", "Missing checks", "Skipped", "Failed", "Stale", "Verified"]) expect(html).toContain(label);
    expect(renderToStaticMarkup(<SpecMapView {...props({ snapshot: null, loading: true })} />)).toContain("Loading Spec Map");
    expect(renderToStaticMarkup(<SpecMapView {...props({ snapshot: null, error: "Core disconnected" })} />)).toContain('role="alert"');
    expect(renderToStaticMarkup(<SpecMapView {...props({ snapshot: { ...snapshot, nodes: [], edges: [] } })} />)).toContain("No nodes match these filters");
  });
});

describe("Spec Map keyboard interaction", () => {
  let browser: Browser;
  let page: Page;
  beforeAll(async () => {
    const resolveDir = fileURLToPath(new URL("../../webview/spec-map", import.meta.url));
    const bundled = await build({
      stdin: { contents: `import React from "react"; import {createRoot} from "react-dom/client"; import {SpecMapView} from "./SpecMapView.tsx";
        const snapshot = ${JSON.stringify(snapshot)};
        const events = document.getElementById("events");
        function App() { const [query, setQuery] = React.useState({}); return <SpecMapView snapshot={snapshot} query={query} loading={false} error={null} onOpen={id => events.textContent = "open:" + id} onRefresh={() => events.textContent = "refresh"} onQuery={q => {setQuery(q); events.textContent = JSON.stringify(q);}} />; }
        createRoot(document.getElementById("root")).render(<App/>);`, resolveDir, loader: "tsx" },
      bundle: true, write: false, platform: "browser", format: "iife", jsx: "automatic",
      plugins: [{ name: "native-test-controls", setup(builder) { builder.onResolve({ filter: /\/shared\/controls\.tsx$/ }, () => ({ path: fileURLToPath(new URL("./controls.tsx", import.meta.url)) })); } }],
    });
    browser = await chromium.launch();
    page = await browser.newPage();
    await page.setContent('<div id="root"></div><output id="events"></output>');
    await page.addScriptTag({ content: bundled.outputFiles[0]!.text });
  }, 30_000);
  afterAll(async () => { await browser?.close(); });

  it("opens graph nodes, declared edges, and receipts by keyboard and keeps selection in the list", async () => {
    const node = page.getByRole("button", { name: "Open R3.10: Map navigation", exact: true });
    await node.focus(); await page.keyboard.press("Enter");
    expect(await page.locator("#events").textContent()).toBe("open:criterion:R3.10");
    const edge = page.getByRole("button", { name: "Open Declared coverage: Intended coverage", exact: true });
    await edge.focus(); await page.keyboard.press("Space");
    expect(await page.locator("#events").textContent()).toBe("open:declared:5.9");
    await page.getByRole("button", { name: "List view", exact: true }).click();
    const list = page.getByRole("list", { name: "Spec Map nodes" });
    expect(await list.getByRole("button").count()).toBe(snapshot.nodes.length);
    expect(await page.getByRole("list", { name: "Spec Map connections" }).getByRole("button").count()).toBe(snapshot.edges.length);
    expect(await page.getByRole("button", { name: "Open Declared coverage: Intended coverage", exact: true }).getAttribute("aria-pressed")).toBe("true");
    const receipt = list.getByRole("button", { name: "Open Check receipt", exact: true });
    await receipt.focus(); await page.keyboard.press("Enter");
    expect(await page.locator("#events").textContent()).toBe("open:evidence:5.9");
    expect(await page.getByRole("region", { name: "Selected item" }).textContent()).toContain("npm run check");
    expect(await page.getByRole("region", { name: "Selected item" }).textContent()).toContain("darwin arm64");
    await page.getByRole("button", { name: "Graph view", exact: true }).click();
    expect(await page.getByRole("button", { name: "Open Check receipt", exact: true }).getAttribute("aria-pressed")).toBe("true");
  });

  it("exposes archived approval and checked source identities for a selected receipt", async () => {
    await page.getByRole("button", { name: "Open Check receipt", exact: true }).click();
    const details = await page.getByRole("region", { name: "Selected item" }).textContent();
    for (const value of ["e".repeat(64), "requirements", "b".repeat(64), "design", "Not approved", "tasks", "c".repeat(64), "revision-123", "d".repeat(64)]) expect(details).toContain(value);
    await page.getByRole("button", { name: "List view", exact: true }).click();
    expect(await page.getByRole("region", { name: "Selected item" }).textContent()).toBe(details);
    await page.getByRole("button", { name: "Graph view", exact: true }).click();
  });

  it("applies criterion, task, and state filters through the query callback and can refresh", async () => {
    await page.getByLabel("Criterion", { exact: true }).fill("R3.10", { timeout: 2000 });
    await page.getByLabel("Task", { exact: true }).fill("5.9", { timeout: 2000 });
    await page.getByLabel("State", { exact: true }).selectOption("stale", { timeout: 2000 });
    await page.getByRole("button", { name: "Apply filters", exact: true }).click({ timeout: 2000 });
    expect(JSON.parse((await page.locator("#events").textContent())!)).toEqual({ criterion: "R3.10", task: "5.9", state: "stale" });
    await page.getByRole("button", { name: "Refresh", exact: true }).click();
    expect(await page.locator("#events").textContent()).toBe("refresh");
  });
});
