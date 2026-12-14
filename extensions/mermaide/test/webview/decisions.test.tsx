import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { build } from "esbuild";
import { chromium, type Browser, type Page } from "playwright";
import { fileURLToPath } from "node:url";

let browser: Browser, page: Page, script: string;
beforeAll(async () => {
  const result = await build({ stdin: { contents: `
    import React from 'react'; import {createRoot} from 'react-dom/client';
    import {DecisionsApp} from './DecisionsApp.tsx'; import {DecisionStrip} from './DecisionStrip.tsx';
    const row={id:'dec_'+ 'a'.repeat(32),point:'task_role',mode:'shadow',workspaceHash:'ws',sessionId:'session-a',turnId:'turn-a',messageId:'turn-a:1',atMs:1,backend:'builtin',model:'fake/cheap',state:'Task description',stateHash:'a'.repeat(64),schemaHash:'b'.repeat(64),questions:{role:{type:'choice',instructions:'Choose a role',criteria:{build:null,plan:null}}},prediction:{role:{type:'choice',value:'plan',confidence:0.8,probabilities:{build:0.1,plan:0.9}}},fallback:{role:'build'},effective:{role:'build'},provenance:{role:{source:'stated',calibration:'uncalibrated'}},reason:'shadow',acted:false,latencyMs:17,cached:false,feedback:[]};
    const state=window.decisionsTest={calls:[],row,failSave:false,failLoad:false,pending:[],delay:false,empty:false,cursor:null,session:'session-a'};
    const points=['task_role','compaction_keep'].map(id=>({id,title:id,data:'Task description only',fallback:'Keep the deterministic fallback',threshold:0.8,statistic:'confidence',stateCap:8000,timeoutMs:1000,shadowOnly:id==='compaction_keep'}));
    const settings=points.map(p=>({point:p.id,mode:'off',timeoutMs:1000,revision:0}));
    const metric={point:'task_role',decisions:1,predictedQuestions:1,labeled:0,correct:0,accuracy:null,agreed:0,agreement:0,failed:0,confidenceHistogram:Array.from({length:10},(_,i)=>({from:i/10,to:(i+1)/10,count:i===8?1:0})),userLabeled:0,outcomeLabeled:0,eligibleLabels:0};
    const host={async call(route,request){state.calls.push({route,request});
      if(state.delay&&route==='getDecisions')return await new Promise(resolve=>state.pending.push(resolve));
      if(state.failLoad)return {ok:false,error:{message:'Storage is unavailable',status:503}};
      if(route==='getDecisionSettings')return {ok:true,value:{points,settings}};
      if(route==='getDecisionMetrics')return {ok:true,value:{points:[metric]}};
      if(route==='getDecisions')return {ok:true,value:{records:state.empty?[]:[state.row],nextCursor:state.cursor}};
      if(state.failSave)return {ok:false,error:{message:'Revision changed; reload before saving',status:409}};
      if(route==='putDecisionSettings'){const s=settings.find(s=>s.point===request.body.point);Object.assign(s,request.body,{revision:s.revision+1});return {ok:true,value:{setting:s}};}
      const f={questionId:request.body.questionId,source:'user',verdict:request.body.verdict,correctLabel:request.body.correctLabel??null,revision:1,atMs:2};state.row={...state.row,feedback:[f]};return {ok:true,value:{feedback:f}};
    },subscribe(){return ()=>{}},onReset(listener){state.reset=listener;return ()=>{}},onStatus(){return ()=>{}}};
    const root=createRoot(document.getElementById('root'));
    state.render=()=>root.render(<><DecisionsApp host={host}/><section aria-label="Fixture chat"><DecisionStrip host={host} sessionId={state.session} turnId="turn-a" messageId="turn-a:1" records={[state.row]}/><DecisionStrip host={host} sessionId="another-session" turnId="turn-a" messageId="turn-a:1" records={[state.row]}/></section></>);state.render();
  `, loader: "tsx", resolveDir: fileURLToPath(new URL("../../webview/decisions", import.meta.url)) }, bundle: true, format: "iife", platform: "browser", jsx: "automatic", write: false });
  script = result.outputFiles[0]!.text;
  browser = await chromium.launch();
});
beforeEach(async () => { page = await browser.newPage(); await page.setContent('<div id="root"></div>'); await page.addScriptTag({ content: script }); });
afterAll(async () => { await browser?.close(); });

it("discloses input and uncalibrated probabilities with honest metric denominators", async () => {
  await page.getByRole("heading", { name: "Decisions", exact: true }).waitFor();
  await expect.poll(() => page.getByText("Task description only").count()).toBe(2);
  expect(await page.getByText(/0 labeled/).count()).toBeGreaterThan(0);
  expect(await page.getByText(/0 of 1 predictions/).count()).toBeGreaterThan(0);
  expect(await page.getByText(/200 compatible class labels/).count()).toBeGreaterThan(0);
  expect(await page.getByText(/stated.*uncalibrated/).count()).toBeGreaterThan(0);
  expect(await page.getByRole("img", { name: /Confidence histogram/ }).count()).toBe(1);
  expect(await page.locator('section[aria-label="Fixture chat"] details').count()).toBe(1);
});

it("saves only the chosen point with its revision and prevents compaction on", async () => {
  const role = page.getByRole("group", { name: "task_role settings" });
  await role.getByLabel("Mode").selectOption("shadow");
  await role.getByRole("button", { name: "Save" }).click();
  await expect.poll(() => page.evaluate(() => (window as any).decisionsTest.calls.filter((c: any) => c.route === "putDecisionSettings").length)).toBe(1);
  const call = await page.evaluate(() => (window as any).decisionsTest.calls.find((c: any) => c.route === "putDecisionSettings"));
  expect(call.request.body).toEqual({ point: "task_role", mode: "shadow", timeoutMs: 1000, expectedRevision: 0 });
  expect(await page.getByRole("group", { name: "compaction_keep settings" }).getByLabel("Mode").locator('option[value="on"]').count()).toBe(0);
});

it("binds wrong feedback to the exact message without inventing a correct class", async () => {
  const chat = page.getByRole("region", { name: "Fixture chat" });
  await chat.getByText("Decision details").click();
  await chat.getByRole("button", { name: "Wrong" }).click();
  await expect.poll(() => page.evaluate(() => (window as any).decisionsTest.calls.filter((c: any) => c.route === "postDecisionFeedback").length)).toBe(1);
  const call = await page.evaluate(() => (window as any).decisionsTest.calls.find((c: any) => c.route === "postDecisionFeedback"));
  expect(call.request).toEqual({ params: { id: "dec_" + "a".repeat(32) }, body: { sessionId: "session-a", messageId: "turn-a:1", questionId: "role", verdict: false, expectedRevision: 0 } });
  await chat.getByLabel("Correct class (optional)").selectOption("build");
  await chat.getByRole("button", { name: "Save class label" }).click();
  await expect.poll(() => page.evaluate(() => (window as any).decisionsTest.calls.filter((c: any) => c.route === "postDecisionFeedback").length)).toBe(2);
  expect(await page.evaluate(() => (window as any).decisionsTest.calls.at(-1).request.body)).toMatchObject({ correctLabel: "build", verdict: false, expectedRevision: 1 });
});

it("shows empty history and storage failures without inventing records", async () => {
  await page.getByRole("heading", { name: "Decisions", exact: true }).waitFor();
  await page.evaluate(() => { (window as any).decisionsTest.empty = true; });
  await page.getByRole("button", { name: "Reload", exact: true }).click();
  await page.getByText("No decisions recorded in this workspace.", { exact: true }).waitFor();
  expect(await page.getByRole("region", { name: "Decision history", exact: true }).locator("details").count()).toBe(0);
  await page.evaluate(() => { (window as any).decisionsTest.failLoad = true; });
  await page.getByRole("button", { name: "Reload", exact: true }).click();
  await page.getByRole("alert").filter({ hasText: "Storage is unavailable" }).waitFor();
  expect(await page.getByRole("region", { name: "Decision history", exact: true }).locator("details").count()).toBe(0);
});

it("pages older records explicitly and drops a previous Core response after reset", async () => {
  await page.getByRole("heading", { name: "Decisions", exact: true }).waitFor();
  await page.evaluate(() => { (window as any).decisionsTest.cursor = "older-cursor"; });
  await page.getByRole("button", { name: "Reload", exact: true }).click();
  await page.getByRole("button", { name: "Load older decisions", exact: true }).waitFor();
  await page.evaluate(() => { const state=(window as any).decisionsTest; state.row={...state.row,id:"dec_"+"b".repeat(32)};state.cursor=null; });
  await page.getByRole("button", { name: "Load older decisions", exact: true }).click();
  await expect.poll(() => page.getByRole("region", { name: "Decision history", exact: true }).locator("details").count()).toBe(2);
  const query = await page.evaluate(() => (window as any).decisionsTest.calls.filter((c:any)=>c.route==="getDecisions").at(-1).request.query);
  expect(query).toEqual({ limit: 50, cursor: "older-cursor" });
  await page.evaluate(() => { (window as any).decisionsTest.delay = true; });
  await page.getByRole("button", { name: "Reload", exact: true }).click();
  await expect.poll(() => page.evaluate(() => (window as any).decisionsTest.pending.length)).toBe(1);
  await page.evaluate(() => (window as any).decisionsTest.reset());
  await expect.poll(() => page.evaluate(() => (window as any).decisionsTest.pending.length)).toBe(2);
  await page.evaluate(() => (window as any).decisionsTest.pending[0]({ok:true,value:{records:[],nextCursor:"stale-cursor"}}));
  await page.evaluate(() => (window as any).decisionsTest.pending[1]({ok:true,value:{records:[],nextCursor:null}}));
  await page.getByText("No decisions recorded in this workspace.", { exact: true }).waitFor();
  expect(await page.getByRole("button", { name: "Load older decisions", exact: true }).count()).toBe(0);
});

it("keeps a rejected setting draft explicit until reload", async () => {
  await page.evaluate(() => { (window as any).decisionsTest.failSave = true; });
  const role = page.getByRole("group", { name: "task_role settings" });
  await role.getByLabel("Mode").selectOption("on");
  await role.getByRole("button", { name: "Save" }).click();
  await role.getByRole("alert").waitFor();
  expect(await role.getByLabel("Mode").inputValue()).toBe("on");
  expect(await role.getByRole("alert").textContent()).toContain("Revision changed");
});
