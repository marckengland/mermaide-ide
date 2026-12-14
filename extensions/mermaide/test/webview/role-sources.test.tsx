import { afterAll, beforeAll, expect, it } from "vitest";
import { chromium, type Browser, type Page } from "@playwright/test";
import { build } from "esbuild";
import { fileURLToPath } from "node:url";

let browser: Browser;
let page: Page;
beforeAll(async () => {
  const bundled = await build({ stdin: { contents: `import React from "react";import {createRoot} from "react-dom/client";import {SettingsView} from "./SettingsView.tsx";
    const noop=()=>{};createRoot(document.getElementById("root")).render(<SettingsView providers={[]} presets={[]} roles={{roles:{default:["fake/base"],frontend:["fake/ui"]},resolved:{default:"fake/base",frontend:"fake/workspace"},effective:{default:["fake/base"],frontend:["fake/workspace"]},sources:{default:"user",frontend:"workspace"}}} busy={new Set()} checks={{}} locked={false} onSaveKey={noop} onRemoveKey={noop} onCheck={noop} onApplyPreset={noop} onRetry={noop}/>);`, resolveDir: fileURLToPath(new URL("../../webview/settings", import.meta.url)), loader: "tsx" }, bundle: true, write: false, format: "iife", platform: "browser", jsx: "automatic" });
  browser = await chromium.launch();
  page = await browser.newPage();
  await page.setContent('<div id="root"></div>');
  await page.addScriptTag({ content: bundled.outputFiles[0]!.text });
});
afterAll(async () => { await browser?.close(); });

it("shows workspace role chains and their source without presenting them as user configuration", async () => {
  const row = page.getByRole("row").filter({ has: page.getByRole("rowheader", { name: "frontend", exact: true }) });
  await row.waitFor();
  expect(await row.textContent()).toContain("fake/workspace");
  expect(await row.textContent()).toContain("Workspace");
  expect(await row.textContent()).not.toContain("fake/ui");
  expect(await page.getByRole("region", { name: "Roles now", exact: true }).locator("caption").textContent()).toContain("workspace");
});
