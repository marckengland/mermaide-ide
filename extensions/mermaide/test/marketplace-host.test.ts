import { expect, it } from "vitest";
import { MarketplaceHost } from "../src/marketplace/host.ts";
import type { MarketplaceItem } from "@mermaide/protocol";
const item: MarketplaceItem = { id: "editor:acme.sample", source: "editor", kind: "extension", publisher: "acme", name: "sample", version: "1.1.0", description: "Editor helper", verified: true, verifiedDomain: null, installCount: null, scan: "unavailable", license: "MIT", changelog: null, capabilities: null, compatible: true, versions: ["1.1.0"], installed: null };
function fixture() {
 let owner: object = {}, rows = [{ id: "acme.sample", version: "1.0.0", publisher: "acme", name: "sample", description: "Editor helper", enabled: true, reloadRequired: false, updateAvailable: true }]; const calls: unknown[] = [];
 const host = new MarketplaceHost({ owner: () => owner, trusted: () => true, call: async route => route === "applyMarketplace" ? ({ ok: false, error: { status: 409, code: "conflict", message: "Unknown Core review" } }) : ({ ok: true, value: route === "inspectMarketplaceEditor" ? item : { items: [item], nextOffset: null, registry: { sequence: 1, fresh: true, error: null }, editorError: null } }), native: async input => { if (input.operation !== "list") { calls.push(input); rows = [{ ...rows[0]!, version: input.version as string }]; } return rows; }, openReport: async () => true });
 return { host, calls, restart: () => { owner = {}; }, change: () => { rows[0]!.version = "1.0.1"; } };
}
it("merges native installed state without granting editor entries package scan or capability authority", async () => {
 const h = fixture(), result = await h.host.call("listMarketplace", { query: {} });
 expect(result).toMatchObject({ ok: true, value: { items: [{ source: "editor", scan: "unavailable", capabilities: null, installed: { version: "1.0.0", enabled: true } }] } }); expect(h.calls).toEqual([]);
});
it("requires exact one-use native approval and rejects installation or Core changes since review", async () => {
 for (const change of ["installation", "Core", "none"] as const) {
  const h = fixture(), prepared = await h.host.call("prepareMarketplace", { body: { id: item.id, operation: "update", version: item.version } });
  expect(prepared.ok).toBe(true); if (!prepared.ok) throw Error("review unavailable");
  const review = prepared.value as { id: string; digest: string };
  if (change === "installation") h.change(); if (change === "Core") h.restart();
  const result = await h.host.call("applyMarketplace", { body: { review: review.id, digest: review.digest, reviewed: true } });
  expect(result.ok).toBe(change === "none"); expect(h.calls).toHaveLength(change === "none" ? 1 : 0);
  expect((await h.host.call("applyMarketplace", { body: { review: review.id, digest: review.digest, reviewed: true } })).ok).toBe(false);
 }
});
it("withdraws native theme projections when Core or approved contributions disappear", async () => {
 let owner: object | undefined = {}, available = true; const calls: Record<string, unknown>[] = [];
 const host = new MarketplaceHost({ owner: () => owner, scope: () => "a".repeat(32), trusted: () => true, call: async () => ({ ok: true, value: { themes: available ? [{ id: "package:acme/theme", name: "Night", json: '{"type":"dark"}' }] : [] } }), native: async input => { calls.push(input); return {}; }, openReport: async () => true });
 await host.syncThemes(); expect(calls[0]).toMatchObject({ operation: "syncThemes", scope: "a".repeat(32), themes: [{ id: "package:acme/theme" }] });
 available = false; await host.syncThemes(); expect(calls[1]).toMatchObject({ themes: [] });
 available = true; await host.syncThemes(); owner = undefined; await host.syncThemes(); expect(calls.at(-1)).toMatchObject({ themes: [] });
});
it("can re-enable an already installed native version offline after explicit authority review", async () => {
 const calls: unknown[] = []; let enabled = false;
 const row = () => [{ id: "acme.sample", version: "1.0.0", publisher: "acme", name: "sample", description: "Installed editor helper", enabled, reloadRequired: false, updateAvailable: true }];
 const owner = {}; const host = new MarketplaceHost({ owner: () => owner, trusted: () => true, call: async () => { throw Error("No gallery access is available"); }, native: async input => { if (input.operation !== "list") { calls.push(input); enabled = true; } return row(); }, openReport: async () => true });
 const prepared = await host.call("prepareMarketplace", { body: { id: "editor:acme.sample", operation: "enable" } });
 expect(prepared.ok).toBe(true); if (!prepared.ok) throw Error("No local review");
 const review = prepared.value as { id: string; digest: string };
 expect(calls).toEqual([]); expect(await host.call("applyMarketplace", { body: { review: review.id, digest: review.digest, reviewed: true } })).toMatchObject({ ok: true, value: { applied: true } });
 expect(calls).toHaveLength(1);
});

it("does not present an older native gallery version as an update or prepare its downgrade", async () => {
 const owner={};const host=new MarketplaceHost({owner:()=>owner,trusted:()=>true,call:async()=>({ok:true,value:{items:[item],nextOffset:null,registry:{sequence:1,fresh:true,error:null},editorError:null}}),native:async()=>[{id:'acme.sample',version:'2.0.0',publisher:'acme',name:'sample',description:'Newer installed version',enabled:true,reloadRequired:false,updateAvailable:false}],openReport:async()=>true});
 expect(await host.call('listMarketplace',{query:{}})).toMatchObject({ok:true,value:{items:[{installed:{version:'2.0.0',updateAvailable:false}}]}});
 expect(await host.call('prepareMarketplace',{body:{id:item.id,operation:'update',version:item.version}})).toMatchObject({ok:false});
});
it("paginates native inventory independently so gallery page order cannot hide installed extensions", async () => {
 const owner={}, rows=Array.from({length:100},(_,i)=>({id:'acme.ext'+i,name:'ext'+i,publisher:'acme',version:'1.0.0',description:'Installed fixture',enabled:true,reloadRequired:false,updateAvailable:false}));
 const pages=[rows.slice(50,75),rows.slice(0,25),rows.slice(75,100),[]];
 const host=new MarketplaceHost({owner:()=>owner,trusted:()=>true,native:async()=>rows,openReport:async()=>false,call:async(_route,request)=>({ok:true,value:{items:(pages[Number(request.query?.offset)/25]??[]).map(row=>({...item,id:'editor:'+row.id,publisher:row.publisher,name:row.name,version:row.version})),nextOffset:null,registry:{sequence:1,fresh:true,error:null},editorError:null}})});
 let offset:number|null=0, count=0;const ids=new Set<string>();
 do { const result=await host.call('listMarketplace',{query:{kind:'installed',offset}});expect(result.ok).toBe(true);if(!result.ok)throw Error(result.error.message);const page=result.value as {items:MarketplaceItem[];nextOffset:number|null};for(const item of page.items)ids.add(item.id);offset=page.nextOffset;count++; } while(offset!==null&&count<10);
 expect(ids.size).toBe(100);expect(count).toBe(4);
});
