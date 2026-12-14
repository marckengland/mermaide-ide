import { rmSync } from "node:fs";
import { Engine } from "@mermaide/engine";
import { Keychain } from "@mermaide/keychain";
import { createClient } from "@mermaide/protocol";
import { ProviderDirectory } from "@mermaide/providers";
import { createJobStore, createSessionStore, createTurnStore, migrate, openDatabase } from "@mermaide/storage";
import { openTelemetryStore } from "@mermaide/telemetry";
import { expect, it } from "vitest";
import { memoryBackend } from "../../keychain/test/support/memory.ts";
import { ScriptedModel } from "../../engine/test/support/scripted.ts";
import { createServer, listenLoopback } from "../src/index.ts";
import { testCatalog } from "./support/catalog.ts";
it("protects queue controls with normal HTTP authentication and exposes metadata without private work", async () => {
  const token="test-token-0123456789-abcdefghijklmnopqrstuv", db=openDatabase(":memory:");migrate(db);
  const jobs=createJobStore(db),model=new ScriptedModel([]),engine=new Engine({sessions:createSessionStore(db),turns:createTurnStore(db),jobs,model});
  const {service:catalog,egress,dir}=testCatalog(),telemetry=openTelemetryStore(":memory:");
  const keychain=new Keychain({backend:memoryBackend()}),providers=new ProviderDirectory({catalog:catalog.catalog,keychain,egress,env:{}});
  jobs.create({id:"job_private",kind:"scheduled",scope:"secret workspace",payload:{prompt:"PRIVATE_PROMPT",apiKey:"PRIVATE_CANARY"},now:0});
  const app=createServer({engine,version:"1.0.0",token,status:{pid:1,workspace:dir,workspaceHash:"0".repeat(32),startedAt:"2026-11-06T00:00:00.000Z"},secrets:keychain,catalog,telemetry,providers,
    jobs:{list:()=>({jobs:jobs.list().map(({id,kind,status,attempts,createdAt,updatedAt})=>({id,kind,status,attempts,createdAt,updatedAt})),control:jobs.control()}),
      control:paused=>{jobs.pause(paused);return jobs.control();},
      cancel:id=>{const existed=jobs.get(id);if(existed)jobs.cancel(id,1);return {cancelled:!!existed};}},
  });
  try {
    const baseUrl=`http://127.0.0.1:${await listenLoopback(app,0)}`,client=createClient({baseUrl,token});
    for(const [method,url,body] of [["GET","/mermaide/v1/jobs",undefined],["PUT","/mermaide/v1/jobs/control",{paused:true}],["POST","/mermaide/v1/jobs/job_private/cancel",undefined]] as const) {
      expect((await fetch(baseUrl+url,{method,...(body?{headers:{"content-type":"application/json"},body:JSON.stringify(body)}:{})})).status).toBe(401);
    }
    const list=await client.call("listJobs",{});expect(list.ok).toBe(true);
    expect(JSON.stringify(list)).not.toMatch(/PRIVATE_|secret workspace|payload|checkpoint|leaseOwner/);
    expect(await client.call("putJobControl",{body:{paused:true}})).toMatchObject({ok:true,value:{paused:true,ready:true}});
    expect(jobs.claim("job_private","worker",1)).toBeUndefined();
    expect(await client.call("cancelJob",{params:{id:"job_private"}})).toMatchObject({ok:true,value:{cancelled:true}});
    expect(jobs.get("job_private")?.status).toBe("cancelled");
    expect(await client.call("cancelJob",{params:{id:"foreign_job"}})).toMatchObject({ok:true,value:{cancelled:false}});
    expect(model.requests).toHaveLength(0);
  } finally {await app.close();await engine.close();await egress.close();telemetry.close();db.close();rmSync(dir,{recursive:true,force:true});}
});
