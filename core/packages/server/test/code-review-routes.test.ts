import { reviewHash } from "@mermaide/engine";
import { openTelemetryStore } from "@mermaide/telemetry";
import { join } from "node:path";
import { rmSync } from "node:fs";
import { Keychain } from "@mermaide/keychain";
import { ProviderDirectory } from "@mermaide/providers";
import { createCodeReviewStore } from "@mermaide/storage";
import { CodeReviewRun,CodeReviewSettings,CodeReviewPage } from "@mermaide/protocol";
import { expect,it } from "vitest";
import { createCodeReviewRuntime } from "../../cli/src/code-review/runtime.ts";
import { memoryBackend } from "../../keychain/test/support/memory.ts";
import { harness,ScriptedModel } from "../../engine/test/support/scripted.ts";
import { createServer,listenLoopback } from "../src/server.ts";
import { testCatalog } from "./support/catalog.ts";
it("authenticates review routes, binds revisions and owners, and reads/restarts without model requests",async()=>{
 const model=new ScriptedModel([]),h=harness({model}),token="a".repeat(43),hash="0".repeat(32),{service:catalog,egress,dir}=testCatalog(),keychain=new Keychain({backend:memoryBackend()});
 const runtime=createCodeReviewRuntime({workspace:dir,workspaceHash:hash,engine:h.engine,turns:h.store,store:createCodeReviewStore(h.db),allowed:()=>true,redact:text=>text,profile:async()=>({identity:"b".repeat(64),models:[]})});
 const telemetry=openTelemetryStore(join(dir,"telemetry.db"));
 const server=createServer({engine:h.engine,token,version:"0.0.0",catalog,secrets:keychain,telemetry,codeReviews:runtime,providers:new ProviderDirectory({catalog:catalog.catalog,keychain,egress,env:{}}),status:{workspace:dir,workspaceHash:hash,pid:1,startedAt:"2026-11-05T00:00:00.000Z"}});
 try{const base=`http://127.0.0.1:${await listenLoopback(server,0)}/mermaide/v1/code-reviews`,call=(suffix:string,method="GET",body?:unknown)=>fetch(base+suffix,{method,headers:{authorization:"Bearer "+token,...(body?{"content-type":"application/json"}:{})},...(body?{body:JSON.stringify(body)}:{})});
 expect((await fetch(base)).status).toBe(401);expect((await fetch(base,{method:"POST",headers:{"content-type":"application/json"},body:"{}"})).status).toBe(401);
 expect(CodeReviewSettings.parse(await(await call("/settings")).json())).toMatchObject({revision:0,onStop:false,specTask:false});
 expect((await call("/settings","PUT",{expectedRevision:0,onStop:false,specTask:true,mode:"code"})).status).toBe(200);expect((await call("/settings","PUT",{expectedRevision:0,onStop:true,specTask:true,mode:"code"})).status).toBe(409);
 const response=await call("","POST",{target:{kind:"session",sessionId:h.sessionId}});expect(response.status).toBe(200);const run=CodeReviewRun.parse(await response.json());expect(run).toMatchObject({state:"completed",verdict:"passed",groups:[]});
 expect(CodeReviewPage.parse(await(await call("")).json()).runs.map(row=>row.id)).toEqual([run.id]);expect((await call("/"+run.id+"/stop","POST",{expectedRevision:99})).status).toBe(409);expect((await call("/"+run.id+"/source?path=../secret&side=after")).status).not.toBe(200);const operationKey="cancel-api-fixture",operationId="rev_"+reviewHash({operationKey}).slice(0,32);const cancelled=await call("/"+operationId+"/stop","POST",{operationKey});expect(cancelled.status).toBe(200);expect(await cancelled.json()).toEqual({id:operationId,cancelled:true});expect((await call("","POST",{target:{kind:"session",sessionId:h.sessionId},operationKey})).status).toBe(400);
 expect(model.requests).toHaveLength(0);
 }finally{await server.close();telemetry.close();await runtime.close();await h.engine.close();h.db.close();await egress.close();rmSync(dir,{recursive:true,force:true});}
});
