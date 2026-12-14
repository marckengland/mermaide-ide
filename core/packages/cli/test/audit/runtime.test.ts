import { afterEach, expect, it } from "vitest";
import { mkdtempSync, realpathSync, rmSync, readFileSync, appendFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ActionAuditLog } from "@mermaide/storage";
import { ActionAuditRuntime } from "../../src/audit/runtime.ts";
const roots: string[] = []; afterEach(() => roots.splice(0).forEach(root => rmSync(root, {recursive:true,force:true})));
const workspace = "a".repeat(32), sessionId = "ses_00000000000000000000000000", turnId = "trn_00000000000000000000000000";
function fixture(){ const root=realpathSync(mkdtempSync(join(tmpdir(),"audit-runtime-")));roots.push(root);const log=new ActionAuditLog({directory:join(root,"audit")});return {log,audit:new ActionAuditRuntime(log,workspace)}; }
it("projects only closed metadata, hashes peer identifiers, and omits streamed content",()=>{
 const {log,audit}=fixture(), secret="canary-tool-secret";
 audit.observe({type:"turn.tool_call",data:{sessionId,turnId,toolCallId:secret,name:secret,status:"running"}});
 audit.observe({type:"turn.delta",data:{sessionId,turnId,text:secret}});
 audit.observe({type:"mermaide.attention",data:{attention:{id:"a".repeat(32),sessionId,turnId,status:"answered",answer:{text:secret},detail:{secret}}}});
 const page=log.page(workspace);expect(page.entries.map(e=>e.kind)).toEqual(["attention.state","tool.state"]);expect(page.entries[1]).toMatchObject({action:"other",status:"running",session:sessionId,turn:turnId});expect(page.entries[1]!.subject).toMatch(/^[a-f0-9]{64}$/);expect(readFileSync(log.path,"utf8")).not.toContain(secret);
});
it("blocks subsequent admission after an observation fails and leaves inspection available",()=>{
 const {log,audit}=fixture();audit.require({kind:"core.started",phase:"observed"});appendFileSync(log.path,"foreign");audit.observe({type:"session.created",data:{sessionId}});
 expect(()=>audit.require({kind:"model.call",phase:"intent"})).toThrow(/Audit/);expect(audit.health().complete).toBe(false);expect(log.verify().state).toBe("invalid");
});
it("parses bounded CLI inspection and rejects path or cursor injection",async()=>{
 const {parseCommand}=await import("../../src/args.ts");expect(parseCommand(["audit","--verify","--json","--limit","1","--before","4"])).toMatchObject({ok:true,command:{kind:"audit",args:{verify:true,json:true,limit:1,before:4}}});expect(parseCommand(["audit","--limit","101"]).ok).toBe(false);expect(parseCommand(["audit","--before","0"]).ok).toBe(false);expect(parseCommand(["audit","--file","/etc/passwd"]).ok).toBe(false);
});
it("refuses a contended action without permanently latching admission closed",async()=>{
 const {AuditBusy}=await import("@mermaide/storage"),{log,audit}=fixture(),append=log.append.bind(log);let busy=true;log.append=(workspace,input)=>{if(busy)throw new AuditBusy();return append(workspace,input);};
 expect(()=>audit.require({kind:"model.call",phase:"intent"})).toThrow();busy=false;expect(()=>audit.require({kind:"model.call",phase:"intent"})).not.toThrow();expect(log.page(workspace).entries).toHaveLength(1);
});
it("retains contended observations in a bounded metadata queue and flushes them before admitting effects",async()=>{
 const {AuditBusy}=await import("@mermaide/storage"),{log,audit}=fixture();audit.require({kind:"core.started",phase:"observed"});const append=log.append.bind(log);let busy=true;log.append=(workspace,input)=>{if(busy)throw new AuditBusy();return append(workspace,input);};
 audit.observe({type:"session.created",data:{sessionId}});busy=false;expect(audit.health()).toMatchObject({state:"pending",complete:false});expect(audit.page({}).entries).toEqual([]);audit.require({kind:"model.call",phase:"intent"});expect(audit.health()).toMatchObject({state:"healthy",complete:true});expect(log.page(workspace).entries.map(e=>e.kind)).toEqual(["model.call","session.created","core.started"]);
 busy=true;for(let i=0;i<257;i++)audit.observe({type:"session.created",data:{sessionId}});busy=false;expect(()=>audit.require({kind:"model.call",phase:"intent"})).toThrow();expect(audit.health()).toMatchObject({state:"unavailable",complete:false});
});
