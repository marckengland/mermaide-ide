import { build } from "esbuild";
import { chromium } from "playwright";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

it("keeps Queue as default, selects Auto, and preserves explicit keyboard alternatives", async () => {
  const result = await build({
    stdin: { contents: `import React from "react"; import {createRoot} from "react-dom/client"; import {Composer} from "./Composer.tsx";
      window.sent=[];
      createRoot(document.getElementById("root")).render(<Composer running={true} disabled={false}
        selection={{agent:"build",model:null,effort:null,mode:"autopilot"}} options={undefined}
        onSend={async message=>{window.sent.push(message);return {kind:"sent"}}} onPick={async()=>null} onSelect={()=>{}}/>);`, resolveDir: fileURLToPath(new URL("../../webview/chat", import.meta.url)), loader: "tsx" },
    bundle: true, write: false, platform: "browser", format: "iife", jsx: "automatic",
    plugins: [{ name: "controls", setup(builder) { builder.onResolve({ filter: /\/shared\/controls\.tsx$/ }, () => ({ path: fileURLToPath(new URL("./controls.tsx", import.meta.url)) })); } }],
  });
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage(); await page.setContent('<div id="root"></div>'); await page.addScriptTag({ content: result.outputFiles[0]!.text });
    const box = page.locator("textarea"); await box.waitFor();
    await box.fill("First queued"); await box.press("Enter"); await page.waitForFunction(() => document.querySelector("textarea")?.value === "");
    expect(await page.evaluate(() => (window as unknown as { sent: { mode: string }[] }).sent.at(-1)?.mode)).toBe("queue");
    await page.getByRole("group", { name: "While a turn runs" }).getByRole("button", { name: "Auto", exact: true }).click({ timeout: 2000 });
    expect(await page.getByRole("group", { name: "While a turn runs" }).getByRole("button", { name: "Auto", exact: true }).getAttribute("aria-pressed")).toBe("true");
    await box.fill("Update automatically"); await box.press("Enter"); await page.waitForFunction(() => document.querySelector("textarea")?.value === "");
    expect(await page.evaluate(() => (window as unknown as { sent: { mode: string }[] }).sent.at(-1)?.mode)).toBe("auto");
    await box.fill("Explicit queue"); await box.press("Control+Enter"); await page.waitForFunction(() => document.querySelector("textarea")?.value === "");
    expect(await page.evaluate(() => (window as unknown as { sent: { mode: string }[] }).sent.at(-1)?.mode)).toBe("queue");
    await page.getByRole("button", { name: "Steer", exact: true }).click();
    await box.fill("Explicit steer"); await box.press("Enter"); await page.waitForFunction(() => document.querySelector("textarea")?.value === "");
    expect(await page.evaluate(() => (window as unknown as { sent: { mode: string }[] }).sent.at(-1)?.mode)).toBe("steer");
  } finally { await browser.close(); }
});
