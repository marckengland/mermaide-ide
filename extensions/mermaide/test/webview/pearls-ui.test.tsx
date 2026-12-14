import { afterAll, beforeAll, expect, it } from "vitest";
import { chromium, type Browser } from "@playwright/test";
import { build } from "esbuild";
import { fileURLToPath } from "node:url";
import { pearlInventoryFixture, pearlPlanFixture } from "./support/pearl-fixtures.ts";

let browser: Browser, script: string;
beforeAll(async () => {
  const built = await build({ stdin: { contents: `import React from "react";import{createRoot}from"react-dom/client";import{SkillsApp}from"./SkillsApp.tsx";const calls=[],listeners=[];const host={async call(route,request,schema){calls.push({route,request});let value=route==="listSkills"?window.pearlData.inventory:route==="applySkillUpdate"?{applied:true,message:"Applied exact Pearl",planId:window.pearlData.plan.id,skillKey:window.pearlData.plan.skillKey}:window.pearlData.plan;return{ok:true,value:schema.parse(value)};},subscribe(types,listener){listeners.push(listener);return()=>listeners.splice(listeners.indexOf(listener),1);},onReset(){return()=>{};},onStatus(){return()=>{};}};window.pearlTest={calls,event(){for(const listener of listeners)listener({type:"config.changed",data:{}});}};createRoot(document.getElementById("root")).render(<SkillsApp host={host}/>);`, resolveDir: fileURLToPath(new URL("../../webview/skills", import.meta.url)), loader: "tsx" }, bundle: true, write: false, platform: "browser", format: "iife", jsx: "automatic", plugins: [{ name: "controls", setup(builder) { builder.onResolve({ filter: /\/shared\/controls\.tsx$/ }, () => ({ path: fileURLToPath(new URL("./controls.tsx", import.meta.url)) })); } }] });
  script = built.outputFiles[0]!.text; browser = await chromium.launch();
});
afterAll(async () => { await browser?.close(); });
declare global { interface Window { pearlData: { inventory: typeof pearlInventoryFixture; plan: typeof pearlPlanFixture }; pearlTest: { calls: { route: string; request: { body?: Record<string, unknown> } }[]; event(): void } } }
async function open() {
  const page = await browser.newPage(); await page.setContent('<div id="root"></div>');
  await page.evaluate(data => { window.pearlData = data; }, { inventory: pearlInventoryFixture, plan: pearlPlanFixture });
  await page.addScriptTag({ content: script }); return page;
}
it("reviews Pearl commands, permissions and executable modes through the existing exact-approval flow", async () => {
  const page = await open();
  try {
    await page.getByRole("button", { name: "Review Pearl kit", exact: true }).click();
    await page.getByRole("button", { name: "Prepare review plan", exact: true }).focus(); await page.keyboard.press("Enter");
    const review = page.getByRole("region", { name: "Reviewed plan", exact: true }); await review.waitFor();
    for (const value of [".claude-plugin/plugin.json", "node", "/owned/server.mjs", "echo reviewed-hook", "local.echo", "0o700"]) expect(await review.textContent()).toContain(value);
    expect(await page.locator("img").count()).toBe(0);
    expect(await page.evaluate(() => window.pearlTest.calls.find(call => call.route === "prepareSkillUpdate")?.request.body)).toMatchObject({ kind: "pearl", operation: "update", key: "pearl-key" });
    const apply = page.getByRole("button", { name: "Apply reviewed plan", exact: true }); expect(await apply.isDisabled()).toBe(true);
    await page.getByLabel("I reviewed this exact plan", { exact: true }).check(); await apply.focus(); await page.keyboard.press("Enter");
    await page.getByText("Applied exact Pearl", { exact: true }).waitFor();
    expect(await page.evaluate(() => window.pearlTest.calls.filter(call => call.route === "applySkillUpdate").map(call => call.request.body))).toEqual([{ approvalHash: pearlPlanFixture.approvalHash, reviewed: true, resolveConflicts: false, overrideBlocks: false }]);
  } finally { await page.close(); }
});
it("invalidates a Pearl preview on source edits or config changes and previews registry entries without installing", async () => {
  const page = await open();
  try {
    await page.getByRole("button", { name: "Preview Pearl registry review-kit", exact: true }).click();
    const review = page.getByRole("region", { name: "Reviewed plan", exact: true }); await review.waitFor();
    expect(await page.evaluate(() => window.pearlTest.calls.find(call => call.route === "prepareSkillUpdate")?.request.body)).toMatchObject({ kind: "pearl", operation: "install", source: { kind: "registry", location: "review-kit" } });
    await page.getByLabel("Source location", { exact: true }).fill("different-source"); expect(await review.count()).toBe(0);
    await page.getByRole("button", { name: "Prepare review plan", exact: true }).click(); await review.waitFor();
    await page.evaluate(() => window.pearlTest.event()); await expect.poll(() => review.count()).toBe(0);
    expect(await page.evaluate(() => window.pearlTest.calls.some(call => call.route === "applySkillUpdate"))).toBe(false);
  } finally { await page.close(); }
});
