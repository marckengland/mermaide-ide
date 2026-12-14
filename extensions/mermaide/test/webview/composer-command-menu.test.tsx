import { build } from "esbuild";
import { fileURLToPath } from "node:url";
import { chromium, type Browser, type Page } from "@playwright/test";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

describe("composer command menu", () => {
  let browser: Browser; let page: Page; let script: string;
  beforeAll(async () => {
    const result = await build({ stdin: { contents: `import React from "react"; import {createRoot} from "react-dom/client"; import {Composer} from "./Composer.tsx";
      window.commandSends=[];window.commandFailure=false;
      createRoot(document.getElementById("root")).render(<Composer running={false} disabled={false} selection={{agent:"build",model:null,effort:null,mode:"autopilot"}} options={undefined}
       commands={[{name:"model",description:"Switch model",source:"builtin",usage:"/model [model]",requiresSession:false},{name:"usage",description:"Show spend",source:"builtin",usage:"/usage",requiresSession:false}]}
       incoming={[{kind:"file",label:"#File selected.ts",source:"selected.ts"}]} onIncomingTaken={()=>{}}
       onSend={async draft=>{window.commandSends.push(draft);return window.commandFailure?{kind:"failed",message:"Core refused the command"}:{kind:"sent"};}} onPick={async()=>null} onSelect={()=>{}}/>);`, resolveDir: fileURLToPath(new URL("../../webview/chat", import.meta.url)), loader: "tsx" }, bundle: true, write: false, platform: "browser", format: "iife", jsx: "automatic", plugins: [{ name: "controls", setup(builder) { builder.onResolve({ filter: /\/shared\/controls\.tsx$/ }, () => ({ path: fileURLToPath(new URL("./controls.tsx", import.meta.url)) })); } }] });
    script = result.outputFiles[0]!.text; browser = await chromium.launch();
  });
  afterAll(async () => browser?.close());
  beforeEach(async () => { await page?.close(); page = await browser.newPage(); await page.setContent('<div id="root"></div>'); await page.addScriptTag({ content: script }); await page.locator("textarea").waitFor(); });
  it("filters descriptions from Core, labels source, completes with Tab and invokes only when sent", async () => {
    await page.locator("textarea").fill("/"); await page.getByRole("listbox", { name: "Commands", exact: true }).waitFor({ timeout: 1500 });
    expect(await page.getByRole("option").filter({ hasText: "Switch model" }).textContent()).toContain("Built-in");
    await page.locator("textarea").fill("/us"); expect(await page.getByRole("listbox", { name: "Commands", exact: true }).getByRole("option").count()).toBe(1); await page.keyboard.press("Tab");
    expect(await page.locator("textarea").inputValue()).toBe("/usage "); expect(await page.evaluate(() => (window as unknown as { commandSends: unknown[] }).commandSends.length)).toBe(0);
    await page.keyboard.press("Enter"); await page.waitForFunction(() => (window as unknown as { commandSends: unknown[] }).commandSends.length === 1);
    expect(await page.evaluate(() => (window as unknown as { commandSends: { text: string }[] }).commandSends[0]?.text)).toBe("/usage");
  });
  it("supports arrow selection and Escape and leaves IME Enter untouched", async () => {
    const box = page.locator("textarea"); await box.fill("/"); await page.keyboard.press("ArrowDown"); await page.keyboard.press("Enter"); expect(await box.inputValue()).toBe("/usage ");
    await box.fill("/mo"); await box.dispatchEvent("keydown", { key: "Enter", isComposing: true }); expect(await box.inputValue()).toBe("/mo"); expect(await page.getByRole("listbox", { name: "Commands", exact: true }).count()).toBe(1);
    await page.keyboard.press("Escape"); expect(await page.getByRole("listbox", { name: "Commands", exact: true }).count()).toBe(0); expect(await box.inputValue()).toBe("/mo");
  });
  it("keeps the scrollable list keyboard-operable when it receives focus and returns focus on Escape", async () => {
    const box = page.locator("textarea"); await box.fill("/"); const menu = page.getByRole("listbox", { name: "Commands", exact: true }); await menu.focus(); await page.keyboard.press("ArrowDown");
    expect(await menu.getByRole("option", { selected: true }).textContent()).toContain("/usage"); await page.keyboard.press("Escape"); expect(await box.evaluate((node) => node === document.activeElement)).toBe(true); expect(await menu.count()).toBe(0);
  });
  it("retains the command draft and attached selection when Core refuses invocation", async () => {
    await page.evaluate(() => { (window as unknown as { commandFailure: boolean }).commandFailure = true; }); await page.locator("textarea").fill("/usage "); await page.keyboard.press("Enter"); await page.getByRole("alert").filter({ hasText: "Core refused" }).waitFor();
    expect(await page.locator("textarea").inputValue()).toBe("/usage "); expect(await page.locator(".composer-chips").textContent()).toContain("selected.ts");
  });
});
