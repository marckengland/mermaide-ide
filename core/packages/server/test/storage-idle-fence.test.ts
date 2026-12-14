import { rmSync } from "node:fs";
import { join } from "node:path";
import { Keychain } from "@mermaide/keychain";
import { ProviderDirectory } from "@mermaide/providers";
import { openTelemetryStore } from "@mermaide/telemetry";
import { expect, it } from "vitest";
import { createServer, listenLoopback } from "../src/server.ts";
import { memoryBackend } from "../../keychain/test/support/memory.ts";
import { harness } from "../../engine/test/support/scripted.ts";
import { testCatalog } from "./support/catalog.ts";

it("refuses maintenance during an existing asynchronous draft or background job, then fences atomically when idle",async()=>{
  const h=harness({}),token="a".repeat(43),{service:catalog,egress,dir}=testCatalog(),telemetry=openTelemetryStore(join(dir,"telemetry.db")),secrets=new Keychain({backend:memoryBackend()});
  let announce!:()=>void,release!:()=>void,background=false;const entered=new Promise<void>(resolve=>{announce=resolve;}),blocked=new Promise<void>(resolve=>{release=resolve;});
  const unavailable=async()=>{throw new Error("unused fixture operation");};
  const server=createServer({engine:h.engine,token,version:"0.0.0",catalog,secrets,telemetry,dataMaintenanceBusy:()=>background,providers:new ProviderDirectory({catalog:catalog.catalog,keychain:secrets,egress,env:{}}),status:{workspace:dir,workspaceHash:"0".repeat(32),pid:1,startedAt:"2026-11-03T00:00:00Z"},hookAdmin:{list:unavailable,change:unavailable,run:unavailable,async draft(){announce();await blocked;throw new Error("fixture released");}}});
  try{
    const base="http://127.0.0.1:"+await listenLoopback(server,0),headers={authorization:"Bearer "+token,"content-type":"application/json"};
    const draft=fetch(base+"/mermaide/v1/hooks/draft",{method:"POST",headers,body:JSON.stringify({scope:"workspace",description:"held draft"})});await entered;
    const pause=()=>fetch(base+"/mermaide/v1/storage/maintenance",{method:"PUT",headers,body:'{"active":true}'});
    expect((await pause()).status).toBe(409);expect(h.engine.turns.dataMaintenance).toBe(false);
    release();await draft;background=true;expect((await pause()).status).toBe(409);expect(h.engine.turns.dataMaintenance).toBe(false);
    background=false;expect((await pause()).status).toBe(200);expect(h.engine.turns.dataMaintenance).toBe(true);
  }finally{release();await server.close();await h.engine.close();await egress.close();telemetry.close();h.db.close();rmSync(dir,{recursive:true,force:true});}
});
