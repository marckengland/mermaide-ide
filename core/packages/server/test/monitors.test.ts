import { rmSync } from "node:fs";
import { Engine } from "@mermaide/engine";
import { Keychain } from "@mermaide/keychain";
import { createClient, MonitorDefinition } from "@mermaide/protocol";
import { ProviderDirectory } from "@mermaide/providers";
import { createMonitorStore, createJobStore, createSessionStore, createTurnStore, migrate, openDatabase } from "@mermaide/storage";
import { openTelemetryStore } from "@mermaide/telemetry";
import { expect, it } from "vitest";
import { memoryBackend } from "../../keychain/test/support/memory.ts";
import { ScriptedModel } from "../../engine/test/support/scripted.ts";
import { createServer, listenLoopback } from "../src/index.ts";
import { testCatalog } from "./support/catalog.ts";
it("authenticates monitor admission and requires a fresh revision for controls without provider calls",async()=>{
 const token="test-token-0123456789-abcdefghijklmnopqrstuv",db=openDatabase(":memory:");migrate(db);
 const model=new ScriptedModel([]),engine=new Engine({sessions:createSessionStore(db),turns:createTurnStore(db),model});
 const store=createMonitorStore(db),{service:catalog,egress,dir}=testCatalog(),telemetry=openTelemetryStore(":memory:"),keychain=new Keychain({backend:memoryBackend()}),providers=new ProviderDirectory({catalog:catalog.catalog,keychain,egress,env:{}});
 const app=createServer({engine,version:"1.0.0",token,status:{pid:1,workspace:dir,workspaceHash:"0".repeat(32),startedAt:"2026-11-06T00:00:00.000Z"},secrets:keychain,catalog,telemetry,providers,
  monitors:{remove:(id,input)=>store.remove(id,input.revision,2),list:()=>({monitors:store.list()}),create:definition=>{const session=engine.createSession({mode:"supervised"});if(!session.ok)throw Error();return store.create(definition,session.value.id,0);},control:(id,input)=>store.control(id,input.revision,input.enabled,1)},
 });
 try{
  const baseUrl=`http://127.0.0.1:${await listenLoopback(app,0)}`,client=createClient({baseUrl,token});
  expect((await fetch(baseUrl+"/mermaide/v1/monitors")).status).toBe(401);
  const definition=MonitorDefinition.parse({name:"Health",schedule:{everySeconds:60},check:{kind:"http",url:"https://example.invalid"},condition:{kind:"status",code:503},onTrigger:{kind:"notify"}});
  expect((await fetch(baseUrl+"/mermaide/v1/monitors",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify(definition)})).status).toBe(401);
  const added=await client.call("createMonitor",{body:definition});expect(added.ok).toBe(true);if(!added.ok)throw Error();
  expect(added.value).toMatchObject({enabled:true,revision:1,outcome:"idle"});
  expect(await client.call("listMonitors",{})).toMatchObject({ok:true,value:{monitors:[{id:added.value.id}]}});
  expect(await client.call("controlMonitor",{params:{id:added.value.id},body:{revision:1,enabled:false}})).toMatchObject({ok:true,value:{revision:2,enabled:false}});
  const stale=await client.call("controlMonitor",{params:{id:added.value.id},body:{revision:1,enabled:true}});expect(stale).toMatchObject({ok:false,error:{status:409}});
  expect(await client.call("removeMonitor",{params:{id:added.value.id},body:{revision:2}})).toMatchObject({ok:true,value:{removed:true}});
  expect(await client.call("listMonitors",{})).toMatchObject({ok:true,value:{monitors:[]}});
  expect(model.requests).toHaveLength(0);
 }finally{await app.close();await engine.close();telemetry.close();await egress.close();db.close();rmSync(dir,{recursive:true,force:true});}
});
