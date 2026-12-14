import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { build } from "esbuild";
import { chromium, type Browser, type Page } from "playwright";
import { fileURLToPath } from "node:url";

let browser: Browser, page: Page, script: string;
beforeAll(async () => {
  const result = await build({ stdin: { contents: `
    import React from 'react'; import {createRoot} from 'react-dom/client';
    import {BoardApp} from './BoardApp.tsx';
    const card={id:'bd_'+ 'a'.repeat(32),source:{kind:'mermaide',name:'Mermaide'},column:'working',spec:'demo',root:'.kiro/specs',task:'1.1',worktreeId:'wt_'+'a'.repeat(32),branch:'mermaide/demo/1.1',model:'fake/model',cost:{usd:0.012,complete:false},elapsedMs:65000,activity:{kind:'tool',operation:'shell',silentMs:65000,stalled:false,episode:0},reason:null,executionKey:'445cb6a6-aa38-47d6-929d-f96a6e273b37',canOpen:true,canStop:true,canReview:true,canMerge:false};
    const state=window.boardTest={calls:[],actions:[],crewActions:[],snapshot:{epoch:'23f2948c-f9ed-43e5-8285-1a41f9c11e12',revision:1,cards:[card],candidates:[{spec:'demo',root:'.kiro/specs',tasks:[{id:'1.2',title:'Independent next task'}]}],problem:null},pending:[],delay:false};
    const host={async crewAction(request){state.crewActions.push(request);if(state.holdCrew)return new Promise(resolve=>state.releaseCrew=resolve);return {ok:true,value:null};},async call(route,request){state.calls.push({route,request}); if(route==='queueBoardTasks'&&state.deferQueue)return new Promise(resolve=>state.pendingSaves.push(resolve));if(state.delay&&route==='getBoard')return new Promise(resolve=>state.pending.push(resolve));return {ok:true,value:state.snapshot};},async boardAction(request){state.actions.push(request);return {ok:true,value:null};},subscribe(events,listener){state.event=listener;return ()=>{state.event=null}},onReset(listener){state.reset=listener;return ()=>{}},onStatus(listener){state.status=listener;return ()=>{}}};
    createRoot(document.getElementById('root')).render(<BoardApp host={host}/>);
  `, loader: "tsx", resolveDir: fileURLToPath(new URL("../../webview/board", import.meta.url)) }, bundle: true, format: "iife", platform: "browser", jsx: "automatic", write: false });
  script = result.outputFiles[0]!.text; browser = await chromium.launch();
});
beforeEach(async () => { page = await browser.newPage(); await page.setContent('<div id="root"></div>'); await page.addScriptTag({ content: script }); });
afterAll(async () => { await browser?.close(); });

it("shows five columns, current operation and incomplete cost with ID-scoped keyboard actions", async () => {
  await page.getByRole("heading", { name: "Task Board", exact: true }).waitFor();
  for (const name of ["Queued", "Working", "Waiting on you", "In review", "Done"]) expect(await page.getByRole("heading", { name, exact: true }).count()).toBe(1);
  expect(await page.getByText("Running shell", { exact: true }).count()).toBe(1);
  expect(await page.getByText(/at least.*0.012.*incomplete/i).count()).toBe(1);
  const open = page.getByRole("button", { name: "Open demo / 1.1" });
  await open.focus(); await page.keyboard.press("Enter");
  await expect.poll(() => page.evaluate(() => (window as any).boardTest.actions.length)).toBe(1);
  expect(await page.evaluate(() => (window as any).boardTest.actions[0])).toEqual({ id: "bd_" + "a".repeat(32), action: "open" });
  await page.getByRole("button", { name: "Stop demo / 1.1" }).click();
  await expect.poll(() => page.evaluate(() => (window as any).boardTest.calls.some((call: any) => call.route === "stopBoardTask"))).toBe(true);
  expect(await page.evaluate(() => (window as any).boardTest.calls.find((call: any) => call.route === "stopBoardTask").request)).toEqual({ params: { id: "bd_" + "a".repeat(32) }, body: { operationKey: "445cb6a6-aa38-47d6-929d-f96a6e273b37" } });
});

it("requires selected tasks and explicit independence before queueing", async () => {
  const queue = page.getByRole("button", { name: "Queue selected tasks" });
  await page.getByLabel("1.2 Independent next task").check();
  expect(await queue.isDisabled()).toBe(true);
  await page.getByLabel("These tasks are independent and their prerequisites are merged").check();
  await queue.click();
  await expect.poll(() => page.evaluate(() => (window as any).boardTest.calls.some((call: any) => call.route === "queueBoardTasks"))).toBe(true);
  expect(await page.evaluate(() => (window as any).boardTest.calls.find((call: any) => call.route === "queueBoardTasks").request.body)).toEqual({ spec: "demo", root: ".kiro/specs", tasks: ["1.2"], independent: true });
});

it("invalidates stale cards on Core reset and shows reconnect state", async () => {
  await page.getByRole("button", { name: "Open demo / 1.1" }).waitFor();
  await page.evaluate(() => { const state = (window as any).boardTest; state.delay = true; state.reset(); });
  await expect.poll(() => page.getByRole("button", { name: "Open demo / 1.1" }).count()).toBe(0);
  await page.evaluate(() => (window as any).boardTest.status({ kind: "stopped" }));
  expect(await page.getByText("Core disconnected. Actions are unavailable.", { exact: true }).count()).toBe(1);
});

it("binds task checks and independence to their source across candidate refresh", async () => {
  await page.getByLabel("1.2 Independent next task").check();
  await page.getByLabel("These tasks are independent and their prerequisites are merged").check();
  await page.evaluate(() => { const state = (window as any).boardTest; state.snapshot = { ...state.snapshot, revision: 2, candidates: [{ spec: "other", root: ".kiro/specs", tasks: [{ id: "1.2", title: "Different source task" }] }] }; state.event({ type: "mermaide.board", data: {} }); });
  await page.getByLabel("1.2 Different source task").waitFor();
  expect(await page.getByLabel("1.2 Different source task").isChecked()).toBe(false);
  expect(await page.getByLabel("These tasks are independent and their prerequisites are merged").isChecked()).toBe(false);
  expect(await page.getByRole("button", { name: "Queue selected tasks" }).isDisabled()).toBe(true);
  expect(await page.evaluate(() => (window as any).boardTest.calls.filter((call: any) => call.route === "queueBoardTasks").length)).toBe(0);
});

it("clears an accepted source selection when its own live invalidation arrives before the queue response", async () => {
  await page.getByLabel("1.2 Independent next task").check();
  await page.getByLabel("These tasks are independent and their prerequisites are merged").check();
  await page.evaluate(() => { const state = (window as any).boardTest; state.deferQueue = true; state.pendingSaves = []; });
  await page.getByRole("button", { name: "Queue selected tasks" }).click();
  await expect.poll(() => page.evaluate(() => (window as any).boardTest.pendingSaves.length)).toBe(1);
  await page.evaluate(() => (window as any).boardTest.event({ type: "mermaide.board", data: {} }));
  await expect.poll(() => page.evaluate(() => (window as any).boardTest.calls.filter((call: any) => call.route === "getBoard").length)).toBe(2);
  await page.evaluate(() => { const state = (window as any).boardTest; state.pendingSaves.shift()({ ok: true, value: state.snapshot }); });
  await expect.poll(() => page.getByLabel("1.2 Independent next task").isChecked()).toBe(false);
  expect(await page.getByLabel("These tasks are independent and their prerequisites are merged").isChecked()).toBe(false);
});
it("shows Crew ownership, unknown usage and native-only controls without granting native worktree actions",async()=>{
 await page.getByRole("heading",{name:"Task Board",exact:true}).waitFor();await page.evaluate(()=>{const h=(window as any).boardTest;h.snapshot={...h.snapshot,revision:2,crew:{enabled:true,baseURL:"http://localhost:5476",mode:"api",reason:"ready",version:"0.13.0",connection:"00000000-0000-4000-8000-000000000001",revision:1},cards:[{...h.snapshot.cards[0],id:"cr_"+"b".repeat(32),source:{kind:"crew",name:"Kiro Crew"},spec:"Crew session",task:"<img src=x onerror=alert(1)>",worktreeId:null,branch:null,model:null,cost:{usd:null,complete:false},canOpen:true,canStop:false,canReview:false,canMerge:false}]};h.event();});
 await page.getByRole("button",{name:"Dispatch to Crew",exact:true}).waitFor();await page.getByRole("button",{name:"Dispatch to Crew",exact:true}).focus();await page.keyboard.press("Enter");await expect.poll(()=>page.evaluate(()=>(window as any).boardTest.crewActions.length)).toBe(1);expect(await page.evaluate(()=>(window as any).boardTest.crewActions[0])).toEqual({action:"dispatch"});expect(await page.locator("img").count()).toBe(0);expect(await page.getByRole("button",{name:/Stop Crew/}).count()).toBe(0);expect(await page.getByText("Unknown; usage unavailable",{exact:true}).count()).toBe(1);expect(await page.getByText("Not reported by Crew",{exact:true}).count()).toBe(2);
});

it("keeps native Stop available while an optional Crew command is pending",async()=>{await page.getByRole("button",{name:"Stop demo / 1.1"}).waitFor();await page.evaluate(()=>{const h=(window as any).boardTest;h.holdCrew=true;h.snapshot={...h.snapshot,revision:2,crew:{enabled:true,baseURL:"http://localhost:5476",mode:"api",reason:"ready",version:"0.13.0",connection:"00000000-0000-4000-8000-000000000001",revision:1}};h.event();});await page.getByRole("button",{name:"Dispatch to Crew",exact:true}).click();await expect.poll(()=>page.evaluate(()=>(window as any).boardTest.crewActions.length)).toBe(1);expect(await page.getByRole("button",{name:"Stop demo / 1.1"}).isEnabled()).toBe(true);await page.getByRole("button",{name:"Stop demo / 1.1"}).click();await expect.poll(()=>page.evaluate(()=>(window as any).boardTest.calls.some((c:any)=>c.route==="stopBoardTask"))).toBe(true);});
