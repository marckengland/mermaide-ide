import { createServer } from "node:http";
import { mkdtempSync, mkdirSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { Egress } from "@mermaide/egress";
import { SessionId, TurnId } from "@mermaide/protocol";
import { pluginFetch } from "../../src/plugins/network.ts";
import { PluginCapabilities } from "../../src/plugins/capabilities.ts";
import type { PackageManifest } from "../../src/packages/manifest.ts";
it("checks redirects through a fresh declared-destination proxy before any forbidden connection",async()=>{
 const root=realpathSync(mkdtempSync(join(tmpdir(),"plugin-network-")));let forbidden=0;const denied=createServer((_,response)=>{forbidden++;response.end("forbidden");});await new Promise<void>(resolve=>denied.listen(0,"127.0.0.1",resolve));const address=denied.address();if(!address||typeof address==="string")throw Error("No fixture address");const allowed=createServer((_,response)=>{response.writeHead(302,{location:`http://127.0.0.1:${address.port}/secret`});response.end();});await new Promise<void>(resolve=>allowed.listen(0,"127.0.0.1",resolve));const a=allowed.address();if(!a||typeof a==="string")throw Error("No fixture address");const egress=new Egress({auditLog:join(root,"egress.jsonl"),proxy:{httpProxy:"",httpsProxy:"",noProxy:"*"}});const dirs={workspace:join(root,"ws"),package:join(root,"package"),data:join(root,"data")};for(const dir of Object.values(dirs))mkdirSync(dir);const manifest:PackageManifest={name:"fixture",publisher:"example",version:"1.0.0",type:"plugin",main:"main.mjs",license:"MIT",engines:{mermaide:">=1"},capabilities:{network:[`127.0.0.1:${a.port}`]}};let admissions=0;try{await expect(pluginFetch({url:`http://127.0.0.1:${a.port}/`},{egress,caps:new PluginCapabilities(manifest,dirs),broker:{prepare(){throw Error("unused")},async secret(){throw Error("unused")},async network(){admissions++;return true;}},context:{sessionId:SessionId.parse("ses_01arz3ndektsv4rrffq69g5fav"),turnId:TurnId.parse("trn_01arz3ndektsv4rrffq69g5fav"),callId:"tc_fixture",idempotencyKey:"fixture",signal:new AbortController().signal}})).rejects.toThrow(/capability|scope/i);expect(forbidden).toBe(0);expect(admissions).toBe(1);}finally{await egress.close();await new Promise<void>(resolve=>allowed.close(()=>resolve()));await new Promise<void>(resolve=>denied.close(()=>resolve()));rmSync(root,{recursive:true,force:true});}
});
