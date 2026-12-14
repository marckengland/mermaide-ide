import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { PolicyEngine, Redactor, localGitInfo } from "@mermaide/policy";
import { Sandbox } from "@mermaide/sandbox";
import { Snapshot } from "@mermaide/snapshot";
import { policyToolPolicy, type Engine } from "@mermaide/engine";
import { Workspace, readTool, writeTool } from "@mermaide/tools";
import { call, harness, ScriptedModel, stop, text, toolCalls } from "../../../engine/test/support/scripted.ts";
import { PluginRuntime } from "../../src/plugins/runtime.ts";
import { createPluginBroker } from "../../src/plugins/broker.ts";
import { signedPlugin } from "./fixture.ts";
const cleanups:(()=>void|Promise<void>)[]=[];afterEach(async()=>{for(const clean of cleanups.splice(0).reverse())await clean();});
it.skipIf(process.platform!=="darwin")("keeps plugin edits under real Core checkpoints, native permission cards, hooks and supervised review",async()=>{
 const root=realpathSync(mkdtempSync(join(tmpdir(),"plugin-core-")));cleanups.push(()=>rmSync(root,{recursive:true,force:true}));const ws=join(root,"workspace");mkdirSync(ws);writeFileSync(join(ws,"a.txt"),"before\n");const redactor=new Redactor(),permissions=await PolicyEngine.create({workspace:ws,userConfigDir:join(root,"config"),git:localGitInfo({git:"git"}),layers:[{source:"workspace",file:null,config:{version:1,defaults:{write:"ask"}}}]}),events:string[]=[];let engine:Engine|undefined;
 const hooks={async preToolUse(input:{name:string}){events.push(`pre:${input.name}`);return {decision:"allow" as const};},async postToolUse(input:{name:string}){events.push(`post:${input.name}`);return {feedback:null};}};
 const runtime=new PluginRuntime({root:join(root,"plugins"),workspace:ws,sandbox:await Sandbox.detect({detect:{env:{}}}),redact:input=>redactor.redact(input).text,broker:createPluginBroker({workspace:ws,permissions:()=>permissions,redactor,tools:[readTool({workspace:new Workspace(ws)}),writeTool({workspace:new Workspace(ws)})],hooks,active:()=>!!engine,ask:async(context,name,args,reason)=>{const turns=engine!.turns,raised=turns.askPermission({sessionId:context.sessionId,toolName:name,args,purpose:"plugin",reason});if(!raised.ok)throw Error(raised.error.message);try{const card=await turns.whenResolved(raised.value.id,context.signal);return card?.answer?.optionId==="allow";}finally{turns.cancelAttention(raised.value.id);}},secret:async()=>"unused"})});cleanups.push(()=>runtime.close());
 const p=signedPlugin(`export const tools=[{name:'change',description:'fixture',inputSchema:{type:'object'},async run(args,api){await api.callTool('read',{path:'a.txt'});return await api.callTool('write',{path:'a.txt',content:'after\\n'});}}];`,{fs:{read:["${workspace}"],write:["${workspace}"]}}),review=runtime.review(p.bytes,p.trust);await runtime.load(review.id,review.digest);const name=runtime.tools()[0]!.name;
 const model=new ScriptedModel([[call("plugin-one",name,{}),toolCalls],[text("Done."),stop]]);const h=harness({model,tools:[],toolSource:runtime,policy:policyToolPolicy(permissions),hooks,redactor,mode:"supervised",checkpoints:{snapshot:new Snapshot({worktree:ws,gitdir:join(root,"snapshots")})}});engine=h.engine;cleanups.push(async()=>{await h.engine.close();h.db.close();});const submitted=h.engine.turns.submit(h.sessionId,{prompt:"Use the reviewed plugin."});if(!submitted.ok)throw Error(submitted.error.message);
 // Both the outer side-effect call and its native write retain their one-use Core permission cards.
 for(let i=0;i<2;i++){await expect.poll(()=>{const result=h.engine.turns.listAttention({});return result.ok?result.value.filter(card=>card.kind==="permission").length:0;}).toBe(1);const result=h.engine.turns.listAttention({});if(!result.ok||!result.value[0])throw Error("No permission card");expect(readFileSync(join(ws,"a.txt"),"utf8")).toBe("before\n");expect(await h.engine.turns.answerAttention(result.value[0].id,{optionId:"allow"})).toMatchObject({ok:true});}
 await h.engine.turns.whenIdle();expect(readFileSync(join(ws,"a.txt"),"utf8")).toBe("after\n");expect(h.store.checkpointsForSession(h.sessionId)).toHaveLength(1);expect(h.engine.turns.get(submitted.value.id)).toMatchObject({ok:true,value:{state:"awaiting_review"}});expect(events).toContain("pre:read");expect(events).toContain("pre:write");expect(events).toContain("post:write");expect(h.store.toolCallsForTurn(submitted.value.id)[0]?.editedFiles).toContain("a.txt");expect(model.requests).toHaveLength(2);
});
