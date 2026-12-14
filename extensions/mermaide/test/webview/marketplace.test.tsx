import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { build } from "esbuild";
import { chromium, type Browser, type Page } from "playwright";
import { fileURLToPath } from "node:url";
let browser: Browser, page: Page, script: string;
beforeAll(async () => {
 const result = await build({ stdin: { contents: `
 import React from 'react';import{createRoot}from'react-dom/client';import{MarketplaceApp}from'./MarketplaceApp.tsx';
 const base={kind:'skill',publisher:'acme',name:'sample',version:'1.1.0',description:'Reviewed helper',verified:false,verifiedDomain:null,installCount:null,scan:'passed',license:'MIT',changelog:'A new capability.',capabilities:{fs:{read:[''+ '$' +'{workspace}']},network:['api.example.com']},compatible:true,versions:['1.1.0'],installed:null};
 const pkg={...base,id:'package:acme/sample',source:'package'},editor={...base,id:'editor:acme.sample',source:'editor',kind:'extension',scan:'unavailable',capabilities:null};
 const state=window.marketplaceTest={calls:[],fail:false,delay:false,pending:[],delayPrepare:false,pendingPrepare:[],empty:false,items:[pkg,editor]};
 const host={async call(route,request){state.calls.push({route,request});if(state.fail)return{ok:false,error:{message:'Registry unavailable',status:503}};
 if(route==='listMarketplace'){if(state.delay)return await new Promise(resolve=>state.pending.push(resolve));return{ok:true,value:{items:state.empty?[]:state.items,nextOffset:null,registry:{sequence:2,fresh:true,error:null},editorError:null}};}
 if(route==='inspectMarketplaceEditor')return{ok:true,value:editor};
 if(route==='getMarketplaceItem'){const chosen=state.items.find(item=>item.id===request.query.id);return{ok:true,value:request.query.version==='1.0.0'?{...chosen,version:'1.0.0',compatible:true,license:'Apache-2.0',changelog:'Older compatible release.',capabilities:{}}:chosen};}
 if(route==='prepareMarketplace'){const review={id:'a'.repeat(48),digest:'b'.repeat(64),archiveDigest:'c'.repeat(64),target:pkg.id,source:'package',operation:request.body.operation,version:pkg.version,capabilities:pkg.capabilities,added:[{kind:'network',value:'api.example.com'}],expiresAt:Date.now()+300000,item:pkg,warning:null};state.review=review;if(state.delayPrepare)return await new Promise(resolve=>state.pendingPrepare.push(resolve));return{ok:true,value:review};}
 if(route==='applyMarketplace'){pkg.installed={version:pkg.version,enabled:true,active:true,reason:null,updateAvailable:false};return{ok:true,value:{applied:true,id:pkg.id,operation:'install',message:'Installed reviewed package.',native:null}};}
 return{ok:false,error:{message:'Unsupported fixture route',status:400}};},onReset(listener){state.reset=listener;return()=>{}},onStatus(){return()=>{}},subscribe(){return()=>{}}};
 createRoot(document.getElementById('root')).render(<MarketplaceApp host={host}/>);
 `, loader: "tsx", resolveDir: fileURLToPath(new URL("../../webview/marketplace", import.meta.url)) }, bundle: true, format: "iife", platform: "browser", jsx: "automatic", write: false });
 script = result.outputFiles[0]!.text; browser = await chromium.launch();
});
beforeEach(async () => { page = await browser.newPage(); await page.setContent('<div id="root"></div>'); await page.addScriptTag({ content: script }); });
afterAll(async () => { await browser?.close(); });
it("shows source-qualified merged results and requests search and kind filters", async () => {
 await page.getByRole('button',{name:'acme/sample · Mermaide package'}).waitFor();await page.getByRole('button',{name:'acme/sample · Editor extension'}).waitFor();
 await page.getByLabel('Search Marketplace').fill('helper'); await page.getByRole('button',{name:'Search',exact:true}).click();
 await expect.poll(()=>page.evaluate(()=>(window as any).marketplaceTest.calls.filter((x:any)=>x.route==='listMarketplace').at(-1).request.query.query)).toBe('helper');
 await page.getByLabel('Package kind').selectOption('extension');
 await expect.poll(()=>page.evaluate(()=>(window as any).marketplaceTest.calls.filter((x:any)=>x.route==='listMarketplace').at(-1).request.query.kind)).toBe('extension');
});
it("shows exact capabilities, leaves decline inert and applies only the reviewed digest", async () => {
 await page.getByRole('button',{name:'acme/sample · Mermaide package'}).click();
 await page.getByRole('button',{name:'Install',exact:true}).click();
 await page.getByRole('heading',{name:'Review installation change'}).waitFor();
 expect(await page.getByRole('region',{name:'Review installation change'}).innerText()).toContain('api.example.com');
 await page.getByRole('button',{name:'Cancel review'}).click();
 expect(await page.evaluate(()=>(window as any).marketplaceTest.calls.filter((x:any)=>x.route==='applyMarketplace').length)).toBe(0);
 await page.getByRole('button',{name:'Install',exact:true}).click();await page.getByLabel('I reviewed this exact version and its authority').check();await page.getByRole('button',{name:'Confirm change'}).click();
 await page.getByText('Installed reviewed package.',{exact:true}).waitFor();
 expect(await page.evaluate(()=>(window as any).marketplaceTest.calls.find((x:any)=>x.route==='applyMarketplace').request.body)).toEqual({review:'a'.repeat(48),digest:'b'.repeat(64),reviewed:true});
});
it("shows empty and failed states and drops replies from a previous Core", async () => {
 await page.getByRole('heading',{name:'Marketplace',exact:true}).waitFor();
 await page.evaluate(()=>{(window as any).marketplaceTest.empty=true});await page.getByRole('button',{name:'Search',exact:true}).click();await page.getByText('No matching packages or editor extensions.').waitFor();
 await page.evaluate(()=>{const s=(window as any).marketplaceTest;s.empty=false;s.delay=true;});await page.getByRole('button',{name:'Search',exact:true}).click();
 await expect.poll(()=>page.evaluate(()=>(window as any).marketplaceTest.pending.length)).toBe(1);
 await page.evaluate(()=>{const s=(window as any).marketplaceTest;s.delay=false;s.empty=true;s.reset();});
 await page.getByText('No matching packages or editor extensions.').waitFor();
 await page.evaluate(()=>{const s=(window as any).marketplaceTest;s.pending[0]({ok:true,value:{items:s.items,nextOffset:null,registry:{sequence:1,fresh:true,error:null},editorError:null}});});
 expect(await page.getByRole('button',{name:'acme/sample · Mermaide package'}).count()).toBe(0);
 await page.evaluate(()=>{(window as any).marketplaceTest.fail=true});await page.getByRole('button',{name:'Search',exact:true}).click();await page.getByRole('alert').filter({hasText:'Registry unavailable'}).waitFor();
});

it("releases the mutation lock when an earlier search invalidates a pending preparation", async () => {
 await page.getByRole('button',{name:'acme/sample · Mermaide package'}).waitFor();
 await page.evaluate(()=>{const s=(window as any).marketplaceTest;s.delay=true;s.delayPrepare=true;});
 await page.getByRole('button',{name:'Search',exact:true}).click();await page.getByRole('button',{name:'acme/sample · Mermaide package'}).click();await page.getByRole('button',{name:'Install',exact:true}).click();
 await expect.poll(()=>page.evaluate(()=>(window as any).marketplaceTest.pendingPrepare.length)).toBe(1);
 await page.evaluate(()=>{const s=(window as any).marketplaceTest;s.pending[0]({ok:true,value:{items:s.items,nextOffset:null,registry:{sequence:2,fresh:true,error:null},editorError:null}});});
 await page.waitForFunction(()=>!document.querySelector('[role=status]')?.textContent?.includes('Loading'));
 await page.evaluate(()=>{const s=(window as any).marketplaceTest;s.pendingPrepare[0]({ok:true,value:s.review});});
 await expect.poll(()=>page.getByRole('button',{name:'Search',exact:true}).isEnabled()).toBe(true);
 expect(await page.getByRole('heading',{name:'Review installation change'}).count()).toBe(0);
});
it("loads metadata and compatibility for an older selected version instead of keeping the latest details", async () => {
 await page.getByRole('button',{name:'acme/sample · Mermaide package'}).waitFor();
 await page.evaluate(()=>{const s=(window as any).marketplaceTest;Object.assign(s.items[0],{compatible:false,versions:['1.1.0','1.0.0'],description:'Latest incompatible fixture.'});});await page.getByRole('button',{name:'Search',exact:true}).click();
 await page.getByText('Latest incompatible fixture.',{exact:true}).waitFor();
 await page.getByRole('button',{name:'acme/sample · Mermaide package'}).click();expect(await page.getByRole('button',{name:'Install',exact:true}).isEnabled()).toBe(false);
 await page.getByRole('combobox',{name:/^Version/}).selectOption('1.0.0');
 await expect.poll(()=>page.getByRole('button',{name:'Install',exact:true}).isEnabled()).toBe(true);
 const details=page.getByRole('region',{name:'Selected package'});expect(await details.innerText()).toContain('Older compatible release.');expect(await details.innerText()).toContain('Apache-2.0');expect(await details.innerText()).not.toContain('api.example.com');
});
