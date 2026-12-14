import {join} from "node:path";
import {MemoryStore} from "../../cli/src/memory/store.ts";
import {createMemoryRuntime} from "../../cli/src/memory/runtime.ts";
import { rmSync } from "node:fs";
import { Engine } from "@mermaide/engine";
import { Keychain } from "@mermaide/keychain";
import { createClient, MemoryDraft,SessionId,TurnId } from "@mermaide/protocol";
import { ProviderDirectory } from "@mermaide/providers";
import {  createSessionStore, createTurnStore, migrate, openDatabase } from "@mermaide/storage";
import { openTelemetryStore } from "@mermaide/telemetry";
import { expect, it } from "vitest";
import { memoryBackend } from "../../keychain/test/support/memory.ts";
import { ScriptedModel } from "../../engine/test/support/scripted.ts";
import { createServer, listenLoopback } from "../src/index.ts";
import { testCatalog } from "./support/catalog.ts";
it("authenticates memory controls, binds approval to a digest, and keeps inspection local",async()=>{
 const token="test-token-0123456789-abcdefghijklmnopqrstuv",db=openDatabase(":memory:");migrate(db);
 const model=new ScriptedModel([]),engine=new Engine({sessions:createSessionStore(db),turns:createTurnStore(db),model});
 const {service:catalog,egress,dir}=testCatalog(),telemetry=openTelemetryStore(":memory:"),keychain=new Keychain({backend:memoryBackend()}),providers=new ProviderDirectory({catalog:catalog.catalog,keychain,egress,env:{}});
 const store=new MemoryStore({configDir:join(dir,"memory-config"),dataDir:join(dir,"memory-data"),repo:"workspace",hasSecrets:value=>value.includes("PRIVATE_CANARY")});
 const memory=createMemoryRuntime({store,source:()=>{throw Error("No draft source");},redact:value=>value,draft:async()=>{throw Error("No model permitted");},changed:()=>{}});
 const app=createServer({engine,version:"1.0.0",token,status:{pid:1,workspace:dir,workspaceHash:"0".repeat(32),startedAt:"2026-11-06T00:00:00.000Z"},secrets:keychain,catalog,telemetry,providers,memory});
 try{
  const baseUrl=`http://127.0.0.1:${await listenLoopback(app,0)}`,client=createClient({baseUrl,token});
  expect((await fetch(baseUrl+"/mermaide/v1/memory")).status).toBe(401);
  const draft=MemoryDraft.parse({scope:"repo",kind:"preference",content:"Prefer TypeScript.",evidence:["Explicit preference."],strength:0.9});
  const added=await client.call("proposeMemory",{body:draft});expect(added.ok).toBe(true);if(!added.ok)throw Error();
  expect(await client.call("listMemory",{})).toMatchObject({ok:true,value:{settings:{enabled:false},entries:[{status:"proposed"}]}});
  const approved=await client.call("reviewMemory",{params:{id:added.value.id},body:{revision:1,digest:added.value.digest,decision:"approve",allowGlobal:false}});expect(approved).toMatchObject({ok:true,value:{status:"approved",revision:2}});if(!approved.ok)throw Error();
  expect(await client.call("reviewMemory",{params:{id:added.value.id},body:{revision:1,digest:added.value.digest,decision:"reject",allowGlobal:false}})).toMatchObject({ok:false,error:{status:409}});
  expect(await client.call("proposeMemory",{body:{...draft,content:"PRIVATE_CANARY"}})).toMatchObject({ok:false,error:{status:400}});
  expect(await client.call("removeMemory",{params:{id:added.value.id},body:{revision:2,digest:approved.value.digest}})).toMatchObject({ok:true,value:{removed:true}});
  expect(model.requests).toHaveLength(0);
 }finally{await app.close();await engine.close();store.close();telemetry.close();await egress.close();db.close();rmSync(dir,{recursive:true,force:true});}
});
it('records explicit outcomes with authentication and revision checks without model calls',async()=>{
 const token='test-token-0123456789-abcdefghijklmnopqrstuv',db=openDatabase(':memory:');migrate(db);const model=new ScriptedModel([]),engine=new Engine({sessions:createSessionStore(db),turns:createTurnStore(db),model});const {service:catalog,egress,dir}=testCatalog(),telemetry=openTelemetryStore(':memory:'),keychain=new Keychain({backend:memoryBackend()}),providers=new ProviderDirectory({catalog:catalog.catalog,keychain,egress,env:{}});const store=new MemoryStore({configDir:join(dir,'memory-config'),dataDir:join(dir,'memory-data'),repo:'workspace',hasSecrets:()=>false});
 const sessionId=SessionId.parse('ses_00000000000000000000000001'),turnId=TurnId.parse('trn_00000000000000000000000001');const memory=createMemoryRuntime({store,source:(session,turn)=>{if(session!==sessionId||turn!==turnId)throw Object.assign(Error('No owned source'),{kind:'not_found'});return {sessionId,turnId,state:'completed',model:null,prompt:'Fix the compiler.',reply:'Fixed.'};},redact:value=>value,draft:async()=>{throw Error('No model permitted');},changed:()=>{}});const app=createServer({engine,version:'1.0.0',token,status:{pid:1,workspace:dir,workspaceHash:'0'.repeat(32),startedAt:'2026-11-06T00:00:00.000Z'},secrets:keychain,catalog,telemetry,providers,memory});
 try{const baseUrl=`http://127.0.0.1:${await listenLoopback(app,0)}`,client=createClient({baseUrl,token}),body={sessionId,turnId,outcome:'accepted' as const,expectedRevision:0,verificationMethod:'Ran the compiler.',evidence:['Compiler exit zero.']};expect((await fetch(baseUrl+'/mermaide/v1/memory/outcomes',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)})).status).toBe(401);expect(await client.call('recordMemoryOutcome',{body})).toMatchObject({ok:true,value:{outcome:'accepted',revision:1}});expect(await client.call('recordMemoryOutcome',{body})).toMatchObject({ok:false,error:{status:409}});expect(await client.call('recordMemoryOutcome',{body:{...body,sessionId:SessionId.parse('ses_00000000000000000000000002')}})).toMatchObject({ok:false,error:{status:404}});expect(await client.call('listMemory',{})).toMatchObject({ok:true,value:{outcomes:[{outcome:'accepted',revision:1}]}});expect(model.requests).toHaveLength(0);
 }finally{await app.close();await engine.close();store.close();telemetry.close();await egress.close();db.close();rmSync(dir,{recursive:true,force:true});}
});
