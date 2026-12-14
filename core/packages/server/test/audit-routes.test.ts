import { mkdtempSync, realpathSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { Keychain } from "@mermaide/keychain";
import { ProviderDirectory } from "@mermaide/providers";
import { ActionAuditLog } from "@mermaide/storage";
import { openTelemetryStore } from "@mermaide/telemetry";
import { AuditPage, routes } from "@mermaide/protocol";
import { createServer, listenLoopback } from "../src/server.ts";
import { memoryBackend } from "../../keychain/test/support/memory.ts";
import { harness, ScriptedModel } from "../../engine/test/support/scripted.ts";
import { testCatalog } from "./support/catalog.ts";
it("authenticates read-only workspace pages in diagnostics mode with no inference or repairs",async()=>{
 const root=realpathSync(mkdtempSync(join(tmpdir(),"audit-api-"))),log=new ActionAuditLog({directory:join(root,"audit")}),workspace="a".repeat(32);log.append(workspace,{kind:"core.started",phase:"observed"});log.append("b".repeat(32),{kind:"core.started",phase:"observed"});
 const before=readFileSync(log.path),model=new ScriptedModel([]),h=harness({model}),token="c".repeat(43),{service:catalog,egress,dir}=testCatalog(),secrets=new Keychain({backend:memoryBackend()}),telemetry=openTelemetryStore(":memory:");
 const app=createServer({engine:h.engine,token,version:"0.0.0",catalog,secrets,telemetry,diagnosticsOnly:true,audit:{page:query=>log.page(workspace,query)},providers:new ProviderDirectory({catalog:catalog.catalog,keychain:secrets,egress,env:{}}),status:{workspace:dir,workspaceHash:workspace,pid:1,startedAt:"2026-11-09T00:00:00.000Z"}});
 try{const base=`http://127.0.0.1:${await listenLoopback(app,0)}`,headers={authorization:`Bearer ${token}`};expect((await fetch(base+routes.getAudit.path)).status).toBe(401);const response=await fetch(base+routes.getAudit.path+"?verify=true&limit=1",{headers});expect(response.status).toBe(200);const page=AuditPage.parse(await response.json());expect(page.integrity).toMatchObject({state:"healthy",entries:2,verification:"full"});expect(page.entries.map(e=>e.workspace)).toEqual([workspace]);expect((await fetch(base+routes.getAudit.path+"?limit=101",{headers})).status).toBe(400);expect(readFileSync(log.path)).toEqual(before);expect(model.requests).toHaveLength(0);}
 finally{await app.close();await h.engine.close();await egress.close();telemetry.close();h.db.close();rmSync(dir,{recursive:true,force:true});rmSync(root,{recursive:true,force:true});}
});
