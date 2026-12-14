import { afterAll,beforeAll,beforeEach,expect,it } from "vitest";
import { build } from "esbuild";
import { chromium,type Browser,type Page } from "playwright";
import { fileURLToPath } from "node:url";
let browser:Browser,page:Page,script:string;
beforeAll(async()=>{const built=await build({stdin:{contents:`
 import React from 'react';import {createRoot} from 'react-dom/client';import {ReviewsApp} from './ReviewsApp.tsx';import {reviewFixture} from '../../test/review-fixture.ts';
 const state=window.reviewTest={calls:[],opened:[],run:reviewFixture(),settings:{revision:0,onStop:false,specTask:false,mode:'code'},pending:[],delay:false};
 const host={async call(route,request,schema){state.calls.push({route,request});let value;
 if(route==='listCodeReviews'){if(state.delay)return new Promise(resolve=>state.pending.push(resolve));value={runs:[state.run],truncated:false,...(state.triaging?{triaging:state.triaging}:{})};}
 else if(route==='listSessions')value={sessions:[]};else if(route==='getCodeReviewSettings')value=state.settings;
 else if(route==='putCodeReviewSettings'){const {expectedRevision,...settings}=request.body;state.settings={...settings,revision:expectedRevision+1};value=state.settings;}
 else if(route==='startCodeReview')value=state.run;else if(route==='stopCodeReview'){state.run={...state.run,state:'stopped',verdict:'incomplete'};value=state.run;}
 return {ok:true,value:schema.parse(value)};},onReset(listener){state.reset=listener;return()=>{};}};
 createRoot(document.getElementById('root')).render(<ReviewsApp host={host} onOpen={(id,finding)=>state.opened.push({id,finding})}/>);
 `,loader:"tsx",resolveDir:fileURLToPath(new URL("../../webview/reviews",import.meta.url))},bundle:true,format:"iife",platform:"browser",jsx:"automatic",write:false});script=built.outputFiles[0]!.text;browser=await chromium.launch();});
beforeEach(async()=>{await page?.close();page=await browser.newPage();await page.setContent('<div id="root"></div>');await page.addScriptTag({content:script});await page.getByText("One confirmed and one unconfirmed finding.",{exact:true}).waitFor();});afterAll(async()=>{await browser?.close();});
it("renders findings as text and opens only confirmed captured comments",async()=>{
 expect(await page.locator("script").count()).toBe(1);expect(await page.getByText("<script>plain model text</script>",{exact:true}).count()).toBe(1);expect(await page.getByRole("button",{name:"Open native comment",exact:true}).count()).toBe(1);
 await page.getByRole("button",{name:"Open native comment",exact:true}).click();expect(await page.evaluate(()=>(window as any).reviewTest.opened)).toEqual([{id:"rev_"+"a".repeat(32),finding:"1".repeat(64)}]);
 await page.evaluate(()=>{const s=(window as any).reviewTest;s.run={...s.run,state:"stale"};});await page.getByRole("button",{name:"Reload",exact:true}).click();await expect.poll(()=>page.getByRole("button",{name:"Open native comment",exact:true}).count()).toBe(0);
});
it("refreshes pending triage and shows duplicate relationships without hiding findings or moving them between groups",async()=>{
 await page.evaluate(()=>{
  const s=(window as any).reviewTest,[first,unconfirmed]=s.run.findings;
  const second={...first,id:"3".repeat(64),message:"Second confirmed description",suggestion:"Original suggested fix"};
  s.run={...s.run,findings:[first,unconfirmed,second]};s.triaging=[s.run.id];
 });
 await page.getByRole("button",{name:"Reload",exact:true}).click();
 await page.getByText("Second confirmed description",{exact:true}).waitFor({timeout:2000});
 await page.evaluate(()=>{
  const s=(window as any).reviewTest,[first,unconfirmed,second]=s.run.findings;
  s.run.triage={order:[unconfirmed.id,second.id,first.id],duplicates:[{findingId:second.id,duplicateOf:first.id}]};s.triaging=[];
 });
 const confirmed=page.getByRole("region",{name:"Confirmed findings",exact:true});
 const unconfirmed=page.getByRole("region",{name:"Unconfirmed findings",exact:true});
 await confirmed.getByText('Possible duplicate of "<script>plain model text</script>"',{exact:true}).waitFor({timeout:5500});
 expect(await confirmed.locator(".review-finding").count()).toBe(2);
 expect(await confirmed.locator(".review-finding").first().textContent()).toContain("Second confirmed description");
 expect(await confirmed.getByText("Original suggested fix",{exact:true}).count()).toBe(1);
 expect(await confirmed.getByText("P1 · regression · a.ts:2 (after)",{exact:true}).count()).toBe(2);
 expect(await unconfirmed.getByText("Unconfirmed security candidate",{exact:true}).count()).toBe(1);
 expect(await unconfirmed.getByRole("button").count()).toBe(0);
 await confirmed.getByRole("button",{name:"Open native comment",exact:true}).first().click();
 expect(await page.evaluate(()=>(window as any).reviewTest.opened[0]?.finding)).toBe("3".repeat(64));
},10000);
it("starts only the selected source and saves opt-in settings with their exact revision using the keyboard",async()=>{
 await page.getByLabel("Review source",{exact:true}).selectOption("staged");await page.getByLabel("Security focus",{exact:true}).check();await page.getByRole("button",{name:"Start independent review",exact:true}).click();
 await expect.poll(()=>page.evaluate(()=>(window as any).reviewTest.calls.filter((c:any)=>c.route==="startCodeReview").length)).toBe(1);
 expect(await page.evaluate(()=>(window as any).reviewTest.calls.find((c:any)=>c.route==="startCodeReview").request.body)).toEqual({target:{kind:"staged",authorModels:[]},mode:"security"});
 await page.getByLabel("Review after Stop",{exact:true}).check();await page.getByRole("button",{name:"Save review settings",exact:true}).focus();await page.keyboard.press("Enter");
 await expect.poll(()=>page.evaluate(()=>(window as any).reviewTest.calls.filter((c:any)=>c.route==="putCodeReviewSettings").length)).toBe(1);expect(await page.evaluate(()=>(window as any).reviewTest.calls.find((c:any)=>c.route==="putCodeReviewSettings").request.body)).toEqual({expectedRevision:0,onStop:true,specTask:false,mode:"code"});
});
it("clears history on reset and ignores a delayed previous-Core snapshot",async()=>{
 await page.evaluate(()=>{(window as any).reviewTest.delay=true;});await page.getByRole("button",{name:"Reload",exact:true}).click();await expect.poll(()=>page.evaluate(()=>(window as any).reviewTest.pending.length)).toBe(1);
 await page.evaluate(()=>{const s=(window as any).reviewTest;s.reset();});await expect.poll(()=>page.evaluate(()=>(window as any).reviewTest.pending.length)).toBe(2);
 await page.evaluate(()=>{const s=(window as any).reviewTest;s.pending[1]({ok:true,value:{runs:[],truncated:false}});});await page.getByText("No code reviews yet.",{exact:true}).waitFor();
 await page.evaluate(()=>{const s=(window as any).reviewTest;s.pending[0]({ok:true,value:{runs:[s.run],truncated:false}});});expect(await page.getByText("One confirmed and one unconfirmed finding.",{exact:true}).count()).toBe(0);
});
it("keeps slow progress refreshes single-flight and does not poll completed history",async()=>{
 const initial=await page.evaluate(()=>(window as any).reviewTest.calls.filter((c:any)=>c.route==="listCodeReviews").length);
 await page.waitForTimeout(3200);expect(await page.evaluate(()=>(window as any).reviewTest.calls.filter((c:any)=>c.route==="listCodeReviews").length)).toBe(initial);
 await page.evaluate(()=>{const s=(window as any).reviewTest;s.run={...s.run,state:"running"};});await page.getByRole("button",{name:"Reload",exact:true}).click();await page.getByText("running · incomplete",{exact:true}).waitFor();
 await page.evaluate(()=>{(window as any).reviewTest.delay=true;});await page.getByRole("button",{name:"Reload",exact:true}).click();await expect.poll(()=>page.evaluate(()=>(window as any).reviewTest.pending.length)).toBe(1);await page.waitForTimeout(3200);expect(await page.evaluate(()=>(window as any).reviewTest.pending.length)).toBe(1);
},10000);
