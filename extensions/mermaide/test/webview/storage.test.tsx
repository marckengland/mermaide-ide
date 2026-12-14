import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { build } from "esbuild";
import { chromium, type Browser, type Page } from "playwright";
import { fileURLToPath } from "node:url";

let browser: Browser, page: Page, script: string;
beforeAll(async () => {
  const result = await build({ stdin: { contents: `
    import React from 'react'; import {createRoot} from 'react-dom/client'; import {StorageApp} from './StorageApp.tsx';
    const categories=['sessions','telemetry','snapshots','tool_output','code_graph','docs_cache','agents'];
    const state=window.storageTest={calls:[],commands:[],failSave:false,failLoad:false,delay:false,pending:[]};
    state.report={summary:{categories:categories.map(category=>({category,status:'ready',bytes:4096,logicalBytes:12,knownBytes:4096,files:1,links:0})),other:{category:null,status:'ready',bytes:8192,logicalBytes:24,knownBytes:8192,files:2,links:0},complete:true,totalBytes:36864,totalLogicalBytes:108,allocation:'allocated-files'},retention:{version:1,revision:0,sessionsDays:180,telemetryDays:null,snapshots:{count:50,days:7,maxBytes:2147483648},toolOutputDays:14,docsCacheDays:90}};
    const host={async call(route,request){state.calls.push({route,request});
      if(state.delay&&route==='getStorage')return new Promise(resolve=>state.pending.push(resolve));
      if(state.failLoad)return {ok:false,error:{message:'Storage unavailable',status:503}};
      if(route==='getStorage')return {ok:true,value:structuredClone(state.report)};
      if(state.failSave)return {ok:false,error:{message:'Revision changed; reload',status:409}};
      state.report.retention={...state.report.retention,...request.body.patch,revision:state.report.retention.revision+1};return {ok:true,value:state.report.retention};
    },command(c){state.commands.push(c)},subscribe(){return ()=>{}},onReset(fn){state.reset=fn;return ()=>{}},onStatus(fn){state.status=fn;return ()=>{}}};
    createRoot(document.getElementById('root')).render(<StorageApp host={host}/>);
  `, loader: "tsx", resolveDir: fileURLToPath(new URL("../../webview/storage", import.meta.url)) }, bundle: true, format: "iife", platform: "browser", jsx: "automatic", write: false });
  script = result.outputFiles[0]!.text; browser = await chromium.launch();
});
beforeEach(async () => { page = await browser.newPage(); await page.setContent('<div id="root"></div>'); await page.addScriptTag({ content: script }); await page.getByLabel("Session age in days").waitFor(); });
afterAll(async () => { await browser?.close(); });
it("shows seven categories and protected bytes, sends only fixed native commands, and saves limits without deleting data", async () => {
  expect(await page.getByRole("button", { name: /^Clean / }).count()).toBe(7);
  expect(await page.getByText(/protected.*recovery/i).count()).toBeGreaterThan(0);
  await page.getByRole("button", { name: "Clean sessions", exact: true }).click(); await page.getByRole("button", { name: "Export backup", exact: true }).click();
  expect(await page.evaluate(() => (window as any).storageTest.commands)).toEqual(["mermaide.storage.clean.sessions", "mermaide.storage.export"]);
  await page.getByLabel("Session age in days").fill("30"); await page.getByRole("button", { name: "Save retention", exact: true }).click();
  await page.getByRole("status").filter({ hasText: /saved/i }).waitFor();
  const calls = await page.evaluate(() => (window as any).storageTest.calls);
  expect(calls.find((x: any) => x.route === "putRetention").request.body).toMatchObject({ expectedRevision: 0, patch: { sessionsDays: 30, telemetryDays: null } });
  expect(calls.every((x: any) => ["getStorage", "putRetention"].includes(x.route))).toBe(true);
});
it("keeps a conflicting draft and shows unavailable categories without fabricating zero usage", async () => {
  await page.evaluate(() => { const s=(window as any).storageTest; s.failSave=true; s.report.summary.categories[0]={...s.report.summary.categories[0],status:'unavailable',bytes:null,logicalBytes:null}; s.report.summary.complete=false; s.report.summary.totalBytes=null; s.report.summary.totalLogicalBytes=null; });
  await page.getByLabel("Session age in days").fill("2"); await page.getByRole("button", { name: "Save retention", exact: true }).click(); await page.getByRole("alert").waitFor(); expect(await page.getByLabel("Session age in days").inputValue()).toBe("2");
  await page.getByRole("button", { name: "Reload", exact: true }).click(); await page.getByText("Unavailable", { exact: true }).first().waitFor(); expect(await page.getByRole("button", { name: "Clean sessions", exact: true }).isDisabled()).toBe(true);
});
it("drops delayed replies after a Core reset and recovers from storage errors", async () => {
  await page.evaluate(() => { (window as any).storageTest.delay=true; }); await page.getByRole("button", { name: "Reload", exact: true }).click();
  await page.waitForFunction(() => (window as any).storageTest.pending.length===1);
  await page.evaluate(() => { const s=(window as any).storageTest; s.delay=false; s.failLoad=true; s.reset(); }); await page.getByRole("alert").filter({ hasText: "Storage unavailable" }).waitFor();
  await page.evaluate(() => { const s=(window as any).storageTest; s.pending.shift()({ok:true,value:s.report}); }); expect(await page.getByLabel("Session age in days").count()).toBe(0);
  await page.evaluate(() => { const s=(window as any).storageTest; s.failLoad=false; s.status({kind:'healthy',pid:1}); }); await page.getByLabel("Session age in days").waitFor();
});
