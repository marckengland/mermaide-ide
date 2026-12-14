import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { chromium, type Browser, type Page } from "@playwright/test";
import { build } from "esbuild";
import { fileURLToPath } from "node:url";
import { BUGFIX_EVENT, SPEC_EVENT, SPEC_SOURCE_CHANGED_EVENT, TASK_EVENT, type SpecMapQuery, type SpecMapSnapshot } from "@mermaide/protocol";
import { SpecMapApp } from "../../webview/spec-map/SpecMapApp.tsx";

const specs = { specs: [
  { id: "demo", root: ".kiro/specs", files: ["requirements.md", "design.md", "tasks.md"] },
  { id: "demo", root: ".mermaide/specs", files: ["requirements.md", "tasks.md"] },
] };
const snapshot: SpecMapSnapshot = {
  spec: "demo", root: ".kiro/specs", snapshotId: "a".repeat(64), generatedAt: "2026-11-02T00:00:00.000Z", omitted: { nodes: 0, edges: 0 }, edges: [],
  nodes: [{ id: "task:5.9", kind: "task", label: "Current verified task", state: "verified", reason: "Current passing checks", source: null, receipt: null, details: null }],
};
interface Harness {
  calls: { route: string; request: { params?: { id?: string }; query?: SpecMapQuery } }[];
  navigation: unknown[];
  reply(index: number, value: unknown): void;
  fail(index: number, message: string): void;
  reset(): void;
  event(type: string): void;
  healthy(): void;
  navigationError(message: string | null): void;
}
declare global { interface Window { specMapTest: Harness } }

// Importing the real app makes this a missing-feature failure before the app exists.
void SpecMapApp;

describe("Spec Map app host behavior", () => {
  let browser: Browser;
  let page: Page;
  let script: string;
  beforeAll(async () => {
    const bundled = await build({
      stdin: { contents: `import React from "react"; import {createRoot} from "react-dom/client"; import {SpecMapApp} from "./SpecMapApp.tsx";
        const calls=[], navigation=[], pending=[]; let reset=()=>{}, status=()=>{}, navigationError=null; const listeners=[];
        const host={call(route,request,schema){calls.push({route,request});return new Promise(resolve=>pending.push(result=>resolve(result.ok?{ok:true,value:schema.parse(result.value)}:result)));},
          openSpecMapTarget(request){navigation.push(request);return Promise.resolve(navigationError?{ok:false,error:{status:409,code:"conflict",message:navigationError}}:{ok:true,value:null});},
          subscribe(types,listener){listeners.push({types,listener});return ()=>{};},onReset(listener){reset=listener;return ()=>{};},onStatus(listener){status=listener;return ()=>{};},
          command(){},save:async()=>({ok:true,value:null}),setNetwork:async()=>({ok:true,value:null}),chat(){},chatCall:async()=>({ok:true,value:null}),onChat(){return ()=>{};}};
        window.specMapTest={calls,navigation,navigationError(message){navigationError=message;},reply(index,value){pending[index]({ok:true,value});},fail(index,message){pending[index]({ok:false,error:{kind:"core",message}});},reset(){reset();},event(type){for(const {types,listener} of listeners)if(types.includes(type))listener({type,payload:{spec:"demo",root:".kiro/specs",task:"5.9"}});},healthy(){status({kind:"healthy",version:"test",protocol:1,pid:1});}};
        createRoot(document.getElementById("root")).render(<SpecMapApp host={host} initial={{spec:"demo",query:{root:".kiro/specs",criterion:"3.10",limit:60}}}/>);`, resolveDir: fileURLToPath(new URL("../../webview/spec-map", import.meta.url)), loader: "tsx" },
      bundle: true, write: false, platform: "browser", format: "iife", jsx: "automatic",
      plugins: [{ name: "native-test-controls", setup(builder) { builder.onResolve({ filter: /\/shared\/controls\.tsx$/ }, () => ({ path: fileURLToPath(new URL("./controls.tsx", import.meta.url)) })); } }],
    });
    script = bundled.outputFiles[0]!.text;
    browser = await chromium.launch();
  });
  beforeEach(async () => {
    await page?.close();
    page = await browser.newPage();
    await page.setContent('<div id="root"></div>');
    await page.addScriptTag({ content: script });
  });
  afterAll(async () => { await browser?.close(); });

  const count = () => page.evaluate(() => window.specMapTest.calls.length);
  const reply = (index: number, value: unknown) => page.evaluate(({ index, value }) => window.specMapTest.reply(index, value), { index, value });
  const load = async (map = snapshot) => {
    await expect.poll(count).toBe(1);
    expect(await page.evaluate(() => window.specMapTest.calls[0])).toEqual({ route: "listSpecs", request: {} });
    await reply(0, specs);
    await expect.poll(count).toBe(2);
    expect(await page.evaluate(() => window.specMapTest.calls[1])).toEqual({ route: "getSpecMap", request: { params: { id: "demo" }, query: { root: ".kiro/specs", criterion: "3.10", limit: 60 } } });
    await reply(1, map);
    await page.getByRole("button", { name: "Open Current verified task", exact: true }).waitFor();
  };

  it("opens a criterion's mapped receipt and shows the evidence becoming stale", async () => {
    const mapped = { id: "criterion:3.10", kind: "criterion", label: "R3.10: Mapped", state: "verified", reason: "Current", source: null, receipt: null, details: null } as const;
    const unmapped = { ...mapped, id: "criterion:3.11", label: "R3.11: Unmapped", state: "unverified", reason: "No mapping" } as const;
    const test = { ...mapped, id: "evidence:1", kind: "evidence", label: "5.9: test (passed)", receipt: { task: "5.9", startedAt: snapshot.generatedAt }, details: { command: "npm test" } } as const;
    const map: SpecMapSnapshot = { ...snapshot, nodes: [...snapshot.nodes, mapped, unmapped, test], edges: [
      { id: "mapped-test", from: mapped.id, to: test.id, kind: "evidence", label: "Explicit test claim", source: null },
      { id: "declared-test", from: unmapped.id, to: test.id, kind: "declared", label: "Declared coverage", source: null },
    ] };
    await load(map);
    const details = page.getByRole("region", { name: "Selected item" });
    const action = details.getByRole("button", { name: /^Open receipt/ });
    await page.getByRole("button", { name: "Open R3.10: Mapped" }).press("Enter");
    await expect.poll(() => details.getByText("npm test", { exact: true }).count()).toBe(1);
    await action.click();
    expect(await page.evaluate(() => window.specMapTest.navigation)).toEqual([
      expect.objectContaining({ targetId: mapped.id }),
      { spec: "demo", query: { root: ".kiro/specs", criterion: "3.10", limit: 60 }, snapshotId: map.snapshotId, targetId: "mapped-test" },
    ]);

    await page.evaluate(type => window.specMapTest.event(type), SPEC_SOURCE_CHANGED_EVENT);
    await expect.poll(count).toBe(3);
    await reply(2, { ...map, snapshotId: "b".repeat(64), nodes: [...snapshot.nodes, { ...mapped, state: "stale" }, unmapped, { ...test, state: "stale" }] });
    const checks = details.getByRole("list", { name: "Mapped checks" });
    await expect.poll(() => checks.getByText("Stale", { exact: true }).count()).toBe(1);
    expect(await checks.getByText("npm test", { exact: true }).count()).toBe(1);

    await page.getByRole("button", { name: "Open R3.11: Unmapped" }).press("Enter");
    await expect.poll(() => details.getByRole("heading", { name: unmapped.label }).count()).toBe(1);
    expect(await action.count()).toBe(0);
  });

  it("selects specs by root as well as ID and clears neighborhood filters on a spec change", async () => {
    await load();
    const picker = page.getByLabel("Spec", { exact: true });
    const other = await picker.locator("option").filter({ hasText: ".mermaide/specs/demo" }).getAttribute("value");
    await picker.selectOption(other!);
    await expect.poll(count).toBe(3);
    expect(await page.evaluate(() => window.specMapTest.calls[2])).toEqual({ route: "getSpecMap", request: { params: { id: "demo" }, query: { root: ".mermaide/specs", limit: 60 } } });
    expect(await page.getByRole("button", { name: "Open Current verified task", exact: true }).count()).toBe(0);
  });

  it("navigates with the currently filtered snapshot identity and sends no source path", async () => {
    await load();
    await page.getByLabel("Task", { exact: true }).fill("5.9");
    await page.getByRole("button", { name: "Apply filters", exact: true }).click();
    await expect.poll(count).toBe(3);
    const filtered = { ...snapshot, snapshotId: "b".repeat(64) };
    await reply(2, filtered);
    await page.getByRole("button", { name: "Open Current verified task", exact: true }).click();
    expect(await page.evaluate(() => window.specMapTest.navigation)).toEqual([{ spec: "demo", query: { root: ".kiro/specs", criterion: "3.10", task: "5.9", limit: 60 }, snapshotId: filtered.snapshotId, targetId: "task:5.9" }]);
  });

  it("clears verified results after rejected source navigation and recovers on refresh", async () => {
    await load();
    await page.evaluate(() => window.specMapTest.navigationError("Snapshot changed"));
    await page.getByRole("button", { name: "Open Current verified task", exact: true }).click();
    await page.getByRole("alert").filter({ hasText: "Snapshot changed" }).waitFor();
    expect(await page.getByRole("button", { name: "Open Current verified task", exact: true }).count()).toBe(0);
    await page.evaluate(() => window.specMapTest.navigationError(null));
    await page.getByRole("button", { name: "Refresh", exact: true }).click();
    await expect.poll(count).toBe(3);
    await reply(2, { ...snapshot, snapshotId: "d".repeat(64) });
    await page.getByRole("button", { name: "Open Current verified task", exact: true }).waitFor();
    expect(await page.getByRole("alert").count()).toBe(0);
  });

  it("suppresses a slow old map response and clears verified results on the latest error", async () => {
    await load();
    await page.getByRole("button", { name: "Refresh", exact: true }).click();
    await expect.poll(count).toBe(3);
    await page.evaluate(() => window.specMapTest.reset());
    await expect.poll(count).toBeGreaterThan(3);
    // A reset may reload the spec list before requesting the map again.
    const calls = await page.evaluate(() => window.specMapTest.calls);
    let latest = calls.length - 1;
    if (calls[latest]?.route === "listSpecs") { await reply(latest, specs); await expect.poll(count).toBe(calls.length + 1); latest++; }
    await reply(latest, { ...snapshot, snapshotId: "c".repeat(64), nodes: [{ ...snapshot.nodes[0]!, label: "Newest map result" }] });
    await page.getByRole("button", { name: "Open Newest map result", exact: true }).waitFor();
    await reply(2, snapshot);
    expect(await page.getByRole("button", { name: "Open Current verified task", exact: true }).count()).toBe(0);
    await page.getByRole("button", { name: "Refresh", exact: true }).click();
    await expect.poll(count).toBe(latest + 2);
    await page.evaluate((index) => window.specMapTest.fail(index, "Map unavailable"), latest + 1);
    await page.getByRole("alert").filter({ hasText: "Map unavailable" }).waitFor();
    expect(await page.getByRole("button", { name: "Open Newest map result", exact: true }).count()).toBe(0);
  });

  it("retains a map error when the concurrent spec list succeeds later", async () => {
    await load();
    await page.evaluate(() => window.specMapTest.reset());
    await expect.poll(count).toBe(4);
    await page.evaluate(() => window.specMapTest.fail(3, "Map failed during refresh"));
    await page.getByRole("alert").filter({ hasText: "Map failed during refresh" }).waitFor();
    await reply(2, { specs: [...specs.specs, { id: "newly-discovered", root: ".kiro/specs", files: ["tasks.md"] }] });
    await page.getByRole("option", { name: ".kiro/specs/newly-discovered", exact: true }).waitFor({ state: "attached" });
    expect(await page.getByRole("alert").textContent()).toContain("Map failed during refresh");
    expect(await page.getByRole("button", { name: "Open Current verified task", exact: true }).count()).toBe(0);
  });

  it("recovers a failed spec-list refresh after a successful manual refresh", async () => {
    await load();
    await page.evaluate(() => window.specMapTest.reset());
    await expect.poll(count).toBe(4);
    await page.evaluate(() => window.specMapTest.fail(2, "Spec list unavailable"));
    await reply(3, snapshot);
    await page.getByRole("alert").filter({ hasText: "Spec list unavailable" }).waitFor();
    await page.getByRole("button", { name: "Refresh", exact: true }).click();
    await expect.poll(count).toBeGreaterThan(4);
    const calls = await page.evaluate(() => window.specMapTest.calls);
    for (let index = 4; index < calls.length; index++) await reply(index, calls[index]?.route === "listSpecs" ? specs : snapshot);
    if (!calls.slice(4).some((call) => call.route === "getSpecMap")) {
      await expect.poll(count).toBeGreaterThan(calls.length);
      const recovery = await page.evaluate(() => window.specMapTest.calls);
      for (let index = calls.length; index < recovery.length; index++) await reply(index, recovery[index]?.route === "listSpecs" ? specs : snapshot);
    }
    await page.getByRole("button", { name: "Open Current verified task", exact: true }).waitFor();
    expect(await page.getByRole("alert").count()).toBe(0);
  });

  it.each([TASK_EVENT, SPEC_EVENT, BUGFIX_EVENT])("reloads after %s events", async (event) => {
    await load();
    await page.evaluate((type) => window.specMapTest.event(type), event);
    await expect.poll(count).toBeGreaterThan(2);
  });

  it("invalidates earlier snapshots after a source edit and keeps the selected filters", async () => {
    await load();
    await page.getByRole("button", { name: "Refresh", exact: true }).click();
    await expect.poll(count).toBe(3);
    await page.evaluate(({ event, oldSnapshot }) => {
      window.specMapTest.event(event);
      window.specMapTest.event(event);
      window.specMapTest.reply(2, oldSnapshot);
    }, { event: SPEC_SOURCE_CHANGED_EVENT, oldSnapshot: snapshot });
    await expect.poll(count, { timeout: 2000 }).toBe(4);
    expect(await page.getByRole("button", { name: "Open Current verified task", exact: true }).count()).toBe(0);
    expect(await page.evaluate(() => window.specMapTest.calls[3])).toEqual({
      route: "getSpecMap", request: { params: { id: "demo" }, query: { root: ".kiro/specs", criterion: "3.10", limit: 60 } },
    });
    await reply(3, { ...snapshot, nodes: [{ ...snapshot.nodes[0]!, label: "Stale task after source edit", state: "stale" }] });
    await page.getByRole("button", { name: "Open Stale task after source edit", exact: true }).waitFor();
    expect(await count()).toBe(4);
  });

  it("reloads after the Core becomes healthy", async () => {
    await load();
    await page.evaluate(() => window.specMapTest.healthy());
    await expect.poll(count).toBeGreaterThan(2);
  });

  it("explains an empty spec list", async () => {
    await expect.poll(count).toBe(1);
    await reply(0, { specs: [] });
    await page.getByText("No specs are available.", { exact: true }).waitFor();
    expect(await count()).toBe(1);
  });
});
