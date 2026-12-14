import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { chromium, type Browser, type Page } from "@playwright/test";
import { build } from "esbuild";
import { fileURLToPath } from "node:url";
import { SkillsApp } from "../../webview/skills/SkillsApp.tsx";
import { skillsFixture, skillPlanFixture } from "./support/skills-fixtures.ts";
void SkillsApp;
interface SkillsHarness { calls: { route: string; request: { params?: { id: string }; body?: Record<string, unknown> } }[]; reply(index: number, value: unknown): void; fail(index: number, message: string): void; event(type: string): void }
declare global { interface Window { skillsTest: SkillsHarness } }

describe("reviewed Skills UI", () => {
  let browser: Browser, page: Page, script: string;
  beforeAll(async () => {
    const bundled = await build({ stdin: { contents: `import React from "react";import{createRoot}from"react-dom/client";import{SkillsApp}from"./SkillsApp.tsx";const calls=[],pending=[],listeners=[];const host={call(route,request,schema){calls.push({route,request});return new Promise(resolve=>pending.push(result=>resolve(result.ok?{ok:true,value:schema.parse(result.value)}:result)));},subscribe(types,listener){const item={types,listener};listeners.push(item);return()=>listeners.splice(listeners.indexOf(item),1);},onReset(){return()=>{};},onStatus(){return()=>{};}};window.skillsTest={calls,event(type){for(const {types,listener} of listeners)if(types.includes(type))listener({type,data:{}});},reply(index,value){pending[index]({ok:true,value});},fail(index,message){pending[index]({ok:false,error:{status:409,code:"conflict",message}});}};createRoot(document.getElementById("root")).render(<SkillsApp host={host}/>);`, resolveDir: fileURLToPath(new URL("../../webview/skills", import.meta.url)), loader: "tsx" }, bundle: true, write: false, format: "iife", platform: "browser", jsx: "automatic", plugins: [{ name: "test-controls", setup(builder) { builder.onResolve({ filter: /\/shared\/controls\.tsx$/ }, () => ({ path: fileURLToPath(new URL("./controls.tsx", import.meta.url)) })); } }] });
    script = bundled.outputFiles[0]!.text; browser = await chromium.launch();
  });
  beforeEach(async () => { await page?.close(); page = await browser.newPage(); await page.setContent('<div id="root"></div>'); await page.addScriptTag({ content: script }); });
  afterAll(async () => { await browser?.close(); });
  const count = () => page.evaluate(() => window.skillsTest.calls.length);
  const reply = (index: number, value: unknown) => page.evaluate(({ index, value }) => window.skillsTest.reply(index, value), { index, value });
  const load = async () => { await expect.poll(count).toBe(1); await reply(0, skillsFixture); await page.getByRole("button", { name: "Review Example skill", exact: true }).waitFor(); };
  const prepare = async () => { await load(); await page.getByRole("button", { name: "Review Example skill", exact: true }).click(); await page.getByRole("button", { name: "Prepare review plan", exact: true }).click(); await expect.poll(count).toBe(2); await reply(1, skillPlanFixture); await page.getByRole("region", { name: "Reviewed plan", exact: true }).waitFor(); };

  it("shows names, scope, provenance, manual activation, shadow copies, suggestions and trust findings without applying", async () => {
    await load();
    const text = await page.locator("body").textContent();
    for (const value of ["Example skill", "workspace", "Manual", "revision-1", "TypeScript was detected.", "quarantined", "References a network host.", "External agents"]) expect(text).toContain(value);
    expect(await count()).toBe(1);
  });

  it("prepares without applying, displays complete review data and applies only the exact approved plan", async () => {
    await prepare();
    const details = await page.getByRole("region", { name: "Reviewed plan", exact: true }).textContent();
    for (const value of ["revision-2", "a".repeat(64), "b".repeat(64), "Keep manually maintained instructions.", "Reviewed replacement instructions.", "AskQuestion", "Optional audit unavailable.", "/user/skills/example"]) expect(details).toContain(value);
    const apply = page.getByRole("button", { name: "Apply reviewed plan", exact: true });
    expect(await apply.isDisabled()).toBe(true);
    await page.getByLabel("I reviewed this exact plan", { exact: true }).check();
    await apply.focus(); await page.keyboard.press("Enter"); await expect.poll(count).toBe(3);
    expect(await page.evaluate(() => window.skillsTest.calls[2])).toEqual({ route: "applySkillUpdate", request: { params: { id: "plan-1" }, body: { approvalHash: "f".repeat(64), reviewed: true, resolveConflicts: false, overrideBlocks: false } } });
    await reply(2, { applied: true, message: "Applied reviewed content.", planId: "plan-1", skillKey: "workspace:example" });
    await expect.poll(count).toBe(4); await reply(3, skillsFixture);
    await page.getByText("Applied reviewed content.", { exact: true }).waitFor();
    expect(await page.getByRole("region", { name: "Reviewed plan", exact: true }).count()).toBe(0);
  });

  it("invalidates approval on input changes and ignores slow superseded prepare responses", async () => {
    await prepare(); await page.getByLabel("I reviewed this exact plan", { exact: true }).check();
    await page.getByLabel("Activation", { exact: true }).selectOption("always");
    expect(await page.getByRole("region", { name: "Reviewed plan", exact: true }).count()).toBe(0);
    await page.getByRole("button", { name: "Prepare review plan", exact: true }).click(); await expect.poll(count).toBe(3);
    await page.getByLabel("Activation", { exact: true }).selectOption("manual"); await reply(2, { ...skillPlanFixture, afterActivation: { mode: "always", patterns: [], reason: null } });
    expect(await page.getByRole("region", { name: "Reviewed plan", exact: true }).count()).toBe(0);
    expect(await page.evaluate(() => window.skillsTest.calls.some((call) => call.route === "applySkillUpdate"))).toBe(false);
  });

  it("requires explicit block override and a reason, and reprepares manual-content conflict resolutions", async () => {
    await load(); await page.getByRole("button", { name: "Review Example skill", exact: true }).click(); await page.getByRole("button", { name: "Prepare review plan", exact: true }).click(); await expect.poll(count).toBe(2);
    await reply(1, { ...skillPlanFixture, conflicts: ["Manually maintained content differs."], findings: [{ ...skillPlanFixture.findings[0]!, severity: "block", message: "Blocked risky command." }] });
    await page.getByLabel("Replace manually maintained content", { exact: true }).check();
    expect(await page.getByRole("region", { name: "Reviewed plan", exact: true }).count()).toBe(0);
    await page.getByRole("button", { name: "Prepare review plan", exact: true }).click(); await expect.poll(count).toBe(3);
    expect((await page.evaluate(() => window.skillsTest.calls[2]?.request.body))?.replaceManual).toBe(true);
    await reply(2, { ...skillPlanFixture, id: "plan-2", approvalHash: "e".repeat(64), findings: [{ ...skillPlanFixture.findings[0]!, severity: "block", message: "Blocked risky command." }] });
    await page.getByLabel("I reviewed this exact plan", { exact: true }).check();
    const apply = page.getByRole("button", { name: "Apply reviewed plan", exact: true }); expect(await apply.isDisabled()).toBe(true);
    await page.getByLabel("Override blocking findings for this plan", { exact: true }).check(); expect(await apply.isDisabled()).toBe(true);
    await page.getByLabel("Override reason", { exact: true }).fill("Reviewed and accepted this exact command."); await apply.click(); await expect.poll(count).toBe(4);
    expect((await page.evaluate(() => window.skillsTest.calls[3]?.request.body))?.overrideBlocks).toBe(true);
  });

  it("submits a reviewed apply only once even when activation is repeated before React updates", async () => {
    await prepare(); await page.getByLabel("I reviewed this exact plan", { exact: true }).check();
    await page.getByRole("button", { name: "Apply reviewed plan", exact: true }).evaluate((node) => { if (node instanceof HTMLElement) { node.click(); node.click(); } });
    expect(await count()).toBe(3);
  });

  it("finishes an approved apply when its config-change event arrives before the HTTP reply", async () => {
    await prepare(); await page.getByLabel("I reviewed this exact plan", { exact: true }).check(); await page.getByRole("button", { name: "Apply reviewed plan", exact: true }).click(); await expect.poll(count).toBe(3);
    await page.evaluate(() => window.skillsTest.event("mermaide.skills")); await expect.poll(count).toBe(4); await reply(3, skillsFixture);
    await reply(2, { applied: true, message: "Applied reviewed content.", planId: "plan-1", skillKey: "workspace:example" });
    await expect.poll(() => page.getByText("Applying reviewed plan…", { exact: true }).count()).toBe(0);
    await expect.poll(count).toBe(5); await reply(4, skillsFixture);
    await page.getByText("Applied reviewed content.", { exact: true }).waitFor();
    expect(await page.getByRole("button", { name: "Prepare review plan", exact: true }).isDisabled()).toBe(false);
  });

  it("shows stale apply errors, clears the plan and retains installed skill availability", async () => {
    await prepare(); await page.getByLabel("I reviewed this exact plan", { exact: true }).check(); await page.getByRole("button", { name: "Apply reviewed plan", exact: true }).click(); await expect.poll(count).toBe(3);
    await page.evaluate(() => window.skillsTest.fail(2, "Approved inputs changed; prepare again."));
    await page.getByRole("alert").filter({ hasText: "Approved inputs changed" }).waitFor();
    expect(await page.getByRole("region", { name: "Reviewed plan", exact: true }).count()).toBe(0);
    expect(await page.getByRole("button", { name: "Review Example skill", exact: true }).count()).toBe(1);
  });

  it("installs a builtin registry suggestion only after its manual activation plan is reviewed", async () => {
    await expect.poll(count).toBe(1);
    await reply(0, { ...skillsFixture, suggestions: [{ ...skillsFixture.suggestions[0]!, source: { kind: "registry", location: "builtin-typescript" } }] });
    await page.getByRole("button", { name: "Preview suggestion TypeScript helper", exact: true }).click(); await expect.poll(count).toBe(2);
    expect(await page.evaluate(() => window.skillsTest.calls[1]?.request.body)).toEqual({ operation: "install", source: { kind: "registry", location: "builtin-typescript" }, scope: "workspace", activation: { mode: "manual", patterns: [], reason: null } });
    await reply(1, { ...skillPlanFixture, operation: "install", name: "TypeScript helper", source: { ...skillPlanFixture.source, kind: "registry", location: "builtin-typescript" } });
    expect(await page.getByRole("button", { name: "Apply reviewed plan", exact: true }).isDisabled()).toBe(true);
    expect(await page.evaluate(() => window.skillsTest.calls.some((call) => call.route === "applySkillUpdate"))).toBe(false);
    await page.getByLabel("I reviewed this exact plan", { exact: true }).check(); await page.getByRole("button", { name: "Apply reviewed plan", exact: true }).click(); await expect.poll(count).toBe(3);
    expect((await page.evaluate(() => window.skillsTest.calls[2]?.request.body))?.approvalHash).toBe("f".repeat(64));
  });

  it("previews suggestions, quarantined config review and offline restore without automatic installs", async () => {
    await load(); await page.getByRole("button", { name: "Preview suggestion TypeScript helper", exact: true }).click(); await expect.poll(count).toBe(2);
    expect((await page.evaluate(() => window.skillsTest.calls[1]?.request.body))?.operation).toBe("install"); await reply(1, { ...skillPlanFixture, operation: "install" });
    await page.getByRole("button", { name: "Preview locked restore locked-1", exact: true }).click(); await expect.poll(count).toBe(3);
    expect(await page.evaluate(() => window.skillsTest.calls[2]?.request.body)).toEqual({ operation: "restore", key: "workspace:example", restoreVersion: "locked-1" }); await reply(2, { ...skillPlanFixture, operation: "restore" });
    await page.getByRole("button", { name: "Review config .mermaide/steering/rules.md", exact: true }).click(); await expect.poll(count).toBe(4);
    expect(await page.evaluate(() => window.skillsTest.calls[3]?.request.body)).toEqual({ operation: "review", reviewId: "review-1" });
    expect(await page.evaluate(() => window.skillsTest.calls.some((call) => call.route === "applySkillUpdate"))).toBe(false);
  });

  it("preserves the pinned revision and subtree when choosing a repository copy", async () => {
    await expect.poll(count).toBe(1);
    const copy = { ...skillsFixture.skills[0]!.shadows[0]!, key: "repo-copy", source: { ...skillsFixture.skills[0]!.source, kind: "repository", location: "https://github.com/example/packs", ref: "main", revision: "a".repeat(40), subpath: "skills/example" } };
    await reply(0, { ...skillsFixture, skills: [{ ...skillsFixture.skills[0]!, shadows: [copy] }] });
    await page.getByText("Source copies (1)", { exact: true }).click();
    await page.getByRole("button", { name: "Preview source copy repo-copy", exact: true }).click();
    await expect.poll(count).toBe(2);
    expect(await page.evaluate(() => window.skillsTest.calls[1]?.request.body)).toEqual({ operation: "update", key: skillsFixture.skills[0]!.key, source: { kind: "repository", location: "https://github.com/example/packs", ref: "a".repeat(40), subpath: "skills/example" } });
  });
});
