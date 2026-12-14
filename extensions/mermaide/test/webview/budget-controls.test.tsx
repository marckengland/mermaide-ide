import { chromium, type Browser, type Page } from "@playwright/test";
import { build } from "esbuild";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";

declare global { interface Window { budgetControlsTest: { calls: { route: string; request: unknown }[]; limits: unknown[]; failSave: boolean } } }
let browser: Browser, page: Page | undefined, script: string;
beforeAll(async () => {
  const result = await build({ stdin: { contents: `import React from "react";import {createRoot} from "react-dom/client";import {BudgetControls} from "./BudgetControls.tsx";
    const state=window.budgetControlsTest={calls:[],limits:[],failSave:false};
    const host={async call(route,request){state.calls.push({route,request});if(route==="getBudgets")return {ok:true,value:{limits:state.limits}};if(route==="listSessions")return {ok:true,value:{sessions:[]}};if(route==="listSpecs")return {ok:true,value:{specs:[]}};if(state.failSave)return {ok:false,error:{code:"conflict",message:"The budget revision changed; reload before saving",status:409}};return {ok:true,value:{limit:{id:"new-budget",...request.body,scopeRef:null,workspaceHash:null,timezone:"UTC",revision:1,enabled:true}}};},subscribe(){return ()=>{};},onReset(){return ()=>{};},onStatus(){return ()=>{};}};
    createRoot(document.getElementById("root")).render(<BudgetControls host={host}/>);`, loader: "tsx", resolveDir: fileURLToPath(new URL("../../webview/usage", import.meta.url)) }, bundle: true, format: "iife", platform: "browser", jsx: "automatic", write: false });
  script = result.outputFiles[0]!.text;
  browser = await chromium.launch();
});
beforeEach(async () => { await page?.close(); page = await browser.newPage(); await page.setContent('<main><div id="root"></div></main>'); await page.addScriptTag({ content: script }); });
afterAll(async () => { await page?.close(); await browser?.close(); });

it("loads only on opening and saves an explicit shared monthly limit", async () => {
  expect(await page!.evaluate(() => window.budgetControlsTest.calls)).toHaveLength(0);
  await page!.locator("summary").click();
  await page!.getByRole("button", { name: "Save budget", exact: true }).waitFor();
  await page!.getByLabel("Budget scope", { exact: true }).selectOption("month");
  await page!.getByLabel("Limit (USD)", { exact: true }).fill("0.50");
  await page!.getByLabel("Calendar timezone", { exact: true }).fill("UTC");
  await page!.getByRole("button", { name: "Save budget", exact: true }).click();
  await page!.getByRole("status").filter({ hasText: "Budget saved" }).waitFor();
  const calls = await page!.evaluate(() => window.budgetControlsTest.calls);
  const saves = calls.filter(call => call.route === "putBudget");
  expect(saves).toHaveLength(1);
  expect(saves[0]?.request).toEqual({ body: { scope: "month", limitUsd: 0.5, timezone: "UTC", enabled: true } });
  expect(await page!.getByText("Day and month limits are shared across your Mermaide workspaces.", { exact: true }).isVisible()).toBe(true);
});

it("keeps stale edits explicit and shows known spend, held funds and unknown charges", async () => {
  await page!.evaluate(() => { window.budgetControlsTest.limits = [{ id: "daily", scope: "day", scopeRef: null, workspaceHash: null, timezone: "UTC", limitUsd: 1, revision: 2, enabled: true, period: "2026-11-03", spentUsd: 0.2, reservedUsd: 0.3, unresolvedCalls: 1, breaches: 0 }]; window.budgetControlsTest.failSave = true; });
  await page!.locator("summary").click();
  await page!.getByRole("button", { name: "Edit", exact: true }).click();
  await page!.getByLabel("Limit (USD)", { exact: true }).fill("2");
  await page!.getByRole("button", { name: "Save budget", exact: true }).click();
  await page!.getByRole("alert").filter({ hasText: "revision changed" }).waitFor();
  expect(await page!.getByLabel("Limit (USD)", { exact: true }).inputValue()).toBe("2");
  expect(await page!.getByRole("columnheader", { name: "Known spend", exact: true }).isVisible()).toBe(true);
  expect(await page!.getByRole("columnheader", { name: "Reserved", exact: true }).isVisible()).toBe(true);
  expect(await page!.getByRole("columnheader", { name: "Unresolved calls", exact: true }).isVisible()).toBe(true);
  const saves = await page!.evaluate(() => window.budgetControlsTest.calls.filter(call => call.route === "putBudget"));
  expect(saves).toHaveLength(1);
  expect(saves[0]?.request).toMatchObject({ body: { id: "daily", expectedRevision: 2, limitUsd: 2 } });
});
