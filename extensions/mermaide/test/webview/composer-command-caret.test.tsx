import { build } from "esbuild";
import { chromium } from "playwright";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

it("keeps a new user selection after command completion instead of moving it on a later frame", async () => {
  const result = await build({
    stdin: {
      contents: `import React from "react"; import {createRoot} from "react-dom/client"; import {Composer} from "./Composer.tsx";
        createRoot(document.getElementById("root")).render(<Composer running={false} disabled={false}
          selection={{agent:"build",model:null,effort:null,mode:"autopilot"}} options={undefined}
          commands={[{name:"model",description:"Switch model",source:"builtin",usage:"/model [model]",requiresSession:false}]}
          onSend={async()=>({kind:"sent"})} onPick={async()=>null} onSelect={()=>{}}/>);`,
      resolveDir: fileURLToPath(new URL("../../webview/chat", import.meta.url)),
      loader: "tsx",
    },
    bundle: true, write: false, platform: "browser", format: "iife", jsx: "automatic",
    plugins: [{ name: "controls", setup(builder) {
      builder.onResolve({ filter: /\/shared\/controls\.tsx$/ }, () => ({ path: fileURLToPath(new URL("./controls.tsx", import.meta.url)) }));
    } }],
  });
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    await page.setContent('<div id="root"></div>');
    await page.addScriptTag({ content: result.outputFiles[0]!.text });
    const box = page.locator("textarea"); await box.waitFor();
    await page.evaluate(() => {
      const frames: FrameRequestCallback[] = [];
      (window as unknown as { deferredFrames: FrameRequestCallback[] }).deferredFrames = frames;
      window.requestAnimationFrame = (callback) => { frames.push(callback); return frames.length; };
    });
    await box.fill("/");
    await page.getByRole("listbox", { name: "Commands", exact: true }).waitFor();
    await page.keyboard.press("Tab");
    await page.waitForFunction(() => document.querySelector("textarea")?.value === "/model ");
    await page.evaluate(() => {
      document.querySelector("textarea")!.select();
      const frames = (window as unknown as { deferredFrames: FrameRequestCallback[] }).deferredFrames;
      for (const callback of frames.splice(0)) callback(performance.now());
    });
    await page.keyboard.insertText("/usage");
    expect(await box.inputValue()).toBe("/usage");
  } finally { await browser.close(); }
});
