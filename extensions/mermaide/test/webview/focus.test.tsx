import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { chromium, type Browser, type Page } from "@playwright/test";
import { build } from "esbuild";
import { fileURLToPath } from "node:url";

let browser: Browser, page: Page, script: string;
beforeAll(async () => {
  script = (await build({ stdin: { contents: `import React from "react";import {createRoot} from "react-dom/client";import {FocusFrame} from "./FocusFrame.tsx";
  const a="ses_0000000000000000000000000a",b="ses_0000000000000000000000000b",calls=[],pending=[],events=[],resets=[];let focus;
  const host={onFocusLayout(fn){focus=fn;return()=>{}},command(cmd){calls.push({command:cmd})},call(route,request,schema){calls.push({route,request});return new Promise(resolve=>pending.push(value=>resolve({ok:true,value:schema.parse(value)})))},subscribe(types,fn){events.push({types,fn});return()=>events.splice(events.findIndex(x=>x.fn===fn),1)},onReset(fn){resets.push(fn);return()=>resets.splice(resets.indexOf(fn),1)}};
  window.focusTest={calls,reply(i,value){pending[i](value)},focus(value){focus(value)},reset(){resets.forEach(fn=>fn())}};
  function App(){const [id,setId]=React.useState(a);return <FocusFrame host={host} surface="editor" healthy={true} sessionId={id} sessions={[{id:a,title:"First session",status:"idle"},{id:b,title:"Second session",status:"running"}]} attention={[{sessionId:b}]} onSelect={setId}><textarea aria-label="Draft" defaultValue="retained draft"/></FocusFrame>}createRoot(document.getElementById("root")).render(<App/>);`, resolveDir: fileURLToPath(new URL("../../webview/chat", import.meta.url)), loader: "tsx" }, bundle: true, write: false, format: "iife", platform: "browser", jsx: "automatic" })).outputFiles[0]!.text;
  browser = await chromium.launch();
});
beforeEach(async () => { await page?.close(); page = await browser.newPage(); await page.setContent('<div id="root"></div>'); await page.addScriptTag({ content: script }); });
afterAll(async () => { await browser?.close(); });

it("keeps the mounted draft through toggles, collapses the rail and navigates history", async () => {
  await page.getByRole("textbox", { name: "Draft" }).fill("edited draft");
  await page.evaluate(() => (window as any).focusTest.focus(true));
  await page.getByRole("button", { name: /Second session/ }).click();
  await page.getByRole("button", { name: "Back", exact: true }).click();
  expect(await page.getByRole("button", { name: "First session", exact: true }).getAttribute("aria-current")).toBe("page");
  await page.getByRole("button", { name: "Forward", exact: true }).click();
  expect(await page.getByRole("button", { name: /Second session/ }).getAttribute("aria-current")).toBe("page");
  await page.getByRole("button", { name: "Collapse session rail" }).click();
  expect(await page.getByRole("navigation", { name: "Focus sessions" }).count()).toBe(0);
  await page.getByRole("button", { name: "Expand session rail" }).click();
  await page.evaluate(() => (window as any).focusTest.focus(false));
  expect(await page.getByRole("textbox", { name: "Draft" }).inputValue()).toBe("edited draft");
});

it("binds context to the selected session and discards delayed prior-session content", async () => {
  await page.getByRole("textbox", { name: "Draft" }).waitFor();
  await page.evaluate(() => (window as any).focusTest.focus(true));
  await expect.poll(() => page.evaluate(() => (window as any).focusTest.calls.filter((x:any)=>x.route==="listChanges").length)).toBe(1);
  await page.getByRole("button", { name: /Second session/ }).click();
  await expect.poll(() => page.evaluate(() => (window as any).focusTest.calls.filter((x:any)=>x.route==="listChanges").length)).toBe(2);
  const calls = await page.evaluate(() => (window as any).focusTest.calls);
  expect(calls.filter((x:any)=>x.route==="listChanges")[1].request.params.id).toBe("ses_0000000000000000000000000b");
  await page.evaluate(() => {
    const h=(window as any).focusTest, indexes=h.calls.map((x:any,i:number)=>x.route==="listArtifacts"?i:-1).filter((i:number)=>i>=0);
    const item={id:"art_"+"a".repeat(32),sessionId:"ses_0000000000000000000000000b",turnId:null,kind:"document",title:"Current report",mediaType:"text/markdown",language:null,bytes:4,sha256:"a".repeat(64),createdAt:"2026-11-05T00:00:00.000Z"};
    h.reply(indexes[1],{artifacts:[item]});h.reply(indexes[0],{artifacts:[{...item,sessionId:"ses_0000000000000000000000000a",title:"private-canary"}]});
  });
  await page.getByRole("button", { name: "Current report" }).waitFor();
  expect(await page.locator("body").textContent()).not.toContain("private-canary");
});

it("discards a delayed PNG file read when the user switches to a document", async () => {
  await page.getByRole("button", { name: "Save artifact", exact: true }).click();
  await page.evaluate(() => {
    (window as any).FileReader = class {
      result = "data:image/png;base64,c3RhbGU=";
      onload: (() => void) | undefined;
      readAsDataURL() { (window as any).finishFocusImage = () => this.onload?.(); }
      abort() {}
    };
  });
  await page.getByLabel("Artifact kind", { exact: true }).selectOption("image");
  await page.getByLabel("PNG image", { exact: true }).setInputFiles({ name: "tiny.png", mimeType: "image/png", buffer: Buffer.from("fixture") });
  await page.getByLabel("Artifact kind", { exact: true }).selectOption("document");
  await page.evaluate(() => (window as any).finishFocusImage());
  expect(await page.getByLabel("Artifact content", { exact: true }).inputValue()).toBe("");
});

it("keeps same-name spec roots separate, retains selection across layouts and invalidates reset replies", async () => {
  await page.getByRole("textbox", { name: "Draft" }).waitFor();
  await page.evaluate(() => (window as any).focusTest.focus(true));
  await expect.poll(() => page.evaluate(() => (window as any).focusTest.calls.some((call:any)=>call.route==="listSpecs"))).toBe(true);
  await page.evaluate(() => { const h=(window as any).focusTest; h.reply(h.calls.findIndex((call:any)=>call.route==="listSpecs"), { specs: [".kiro/specs", ".mermaide/specs"].map(root=>({root,id:"shared",files:["tasks.md"]})) }); });
  const picker = page.locator(".focus-context select");
  await picker.selectOption(".kiro/specs/shared");
  await expect.poll(() => page.evaluate(() => (window as any).focusTest.calls.filter((call:any)=>call.route==="getSpecMap").length)).toBe(1);
  await picker.selectOption(".mermaide/specs/shared");
  await expect.poll(() => page.evaluate(() => (window as any).focusTest.calls.filter((call:any)=>call.route==="getSpecMap").length)).toBe(2);
  await page.evaluate(() => {
    const h=(window as any).focusTest, indexes=h.calls.map((call:any,index:number)=>call.route==="getSpecMap"?index:-1).filter((index:number)=>index>=0);
    const map=(root:string,label:string)=>({spec:"shared",root,snapshotId:"a".repeat(64),generatedAt:"2026-11-05T00:00:00.000Z",nodes:[{id:"task:1",kind:"task",label,state:"unverified",reason:"Declared only",source:null,receipt:null,details:null}],edges:[],omitted:{nodes:0,edges:0}});
    h.reply(indexes[1],map(".mermaide/specs","Current source task"));h.reply(indexes[0],map(".kiro/specs","Stale source task"));
  });
  await page.getByText("Current source task · unverified", { exact: true }).waitFor();
  expect(await page.locator("body").textContent()).not.toContain("Stale source task");
  await page.evaluate(() => (window as any).focusTest.focus(false)); await page.evaluate(() => (window as any).focusTest.focus(true));
  expect(await picker.inputValue()).toBe(".mermaide/specs/shared");
  await picker.selectOption(".kiro/specs/shared");
  await expect.poll(() => page.evaluate(() => (window as any).focusTest.calls.filter((call:any)=>call.route==="getSpecMap").length)).toBe(3);
  await page.evaluate(() => (window as any).focusTest.reset());
  await page.evaluate(() => {
    const h=(window as any).focusTest,index=h.calls.findLastIndex((call:any)=>call.route==="getSpecMap");
    h.reply(index,{spec:"shared",root:".kiro/specs",snapshotId:"a".repeat(64),generatedAt:"2026-11-05T00:00:00.000Z",nodes:[{id:"task:1",kind:"task",label:"Stale reset task",state:"unverified",reason:"Declared only",source:null,receipt:null,details:null}],edges:[],omitted:{nodes:0,edges:0}});
  });
  expect(await page.locator("body").textContent()).not.toContain("Stale reset task");
});
