import { mkdirSync,mkdtempSync,realpathSync,rmSync,writeFileSync,readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Catalog } from "@mermaide/catalog";
import { BuiltinDecisionBackend, type ModelRequest } from "@mermaide/engine";
import { ProviderModelClient } from "@mermaide/providers";
import { Snapshot } from "@mermaide/snapshot";
import { createCodeReviewStore } from "@mermaide/storage";
import { openDecisionStore } from "@mermaide/telemetry";
import { expect,it } from "vitest";
import { harness,ScriptedModel,call,toolCalls,text,stop } from "../../engine/test/support/scripted.ts";
import { writeFileTool } from "../../engine/test/support/write-tool.ts";
import { createCodeReviewRuntime } from "../src/code-review/runtime.ts";
import { createDecisionAdvisor, createDecisionRuntime } from "../src/decision-runtime.ts";
it("uses separate pinned Engine sessions, retains source provenance and refuses reviewer writes through the real tool pipeline",async()=>{
 const dir=realpathSync.native(mkdtempSync(join(tmpdir(),"code-review-runtime-"))),workspace=join(dir,"ws");mkdirSync(workspace);writeFileSync(join(workspace,"a.ts"),"before\n");
 const model=new ScriptedModel([[call("author-write","write",{path:"a.ts",content:"after\n"}),toolCalls],[text("Author done"),stop],[call("reviewer-write","write",{path:"a.ts",content:"forbidden\n"}),toolCalls],[text(JSON.stringify({summary:"Checked",findings:[]})),stop]]),snapshot=new Snapshot({worktree:workspace,gitdir:join(dir,"snapshot")});
 const h=harness({model,tools:[writeFileTool(workspace)],checkpoints:{snapshot}});let runtime:ReturnType<typeof createCodeReviewRuntime>|undefined;
 try{h.engine.updateSession(h.sessionId,{model:"p/author",mode:"autopilot"});const turn=h.engine.turns.submit(h.sessionId,{prompt:"Change the fixture."});if(!turn.ok)throw Error(turn.error.message);await h.engine.turns.whenIdle();runtime=createCodeReviewRuntime({workspace,workspaceHash:"a".repeat(32),engine:h.engine,turns:h.store,store:createCodeReviewStore(h.db),snapshot,allowed:()=>true,redact:text=>text,profile:async()=>({identity:"b".repeat(64),models:["p/author","p/reviewer"]})});
 const run=await runtime.start({target:{kind:"session",sessionId:h.sessionId,turnId:turn.value.id},mode:"code",instructions:""}),ended=await runtime.wait(run.id);expect(ended).toMatchObject({state:"completed",verdict:"passed",reviewers:["p/reviewer"]});expect(readFileSync(join(workspace,"a.ts"),"utf8")).toBe("after\n");const child=ended.groups[0]!.workers[0]!;expect(child.sessionId).not.toBe(h.sessionId);expect(h.engine.getSession(child.sessionId)).toMatchObject({ok:true,value:{agent:"review",model:"p/reviewer"}});expect(model.requests.slice(2).every(request=>request.model==="p/reviewer"&&request.tools.every(tool=>tool.name!=="write"))).toBe(true);writeFileSync(join(workspace,"a.ts"),"later\n");expect(await runtime.get(run.id)).toMatchObject({state:"stale",verdict:"incomplete"});
 }finally{await runtime?.close();await h.engine.close();h.db.close();rmSync(dir,{recursive:true,force:true});}
});
it("invalidates completed results when reviewed settings change without replaying model work",async()=>{
 const workspace=realpathSync.native(mkdtempSync(join(tmpdir(),"review-settings-"))),model=new ScriptedModel([]),h=harness({model}),runtime=createCodeReviewRuntime({workspace,workspaceHash:"a".repeat(32),engine:h.engine,turns:h.store,store:createCodeReviewStore(h.db),allowed:()=>true,redact:text=>text,profile:async()=>({identity:"b".repeat(64),models:[]})});
 try{const run=await runtime.start({target:{kind:"session",sessionId:h.sessionId},mode:"code",instructions:""});runtime.configure({expectedRevision:0,onStop:true,specTask:false,mode:"code"});expect(await runtime.get(run.id)).toMatchObject({state:"stale",verdict:"incomplete"});expect(model.requests).toHaveLength(0);}finally{await runtime.close();await h.engine.close();h.db.close();rmSync(workspace,{recursive:true,force:true});}
});
it("does not reproduce Git findings using unstaged helper bytes from another source identity",async()=>{
 const workspace=realpathSync.native(mkdtempSync(join(tmpdir(),"review-git-evidence-")));execFileSync("git",["init","-q",workspace]);writeFileSync(join(workspace,"a.ts"),"const input = req.id;\nreturn query(input);\n");writeFileSync(join(workspace,"helper.ts"),"const source = request.id;\n");execFileSync("git",["-C",workspace,"add","--","a.ts"]);
 const finding={path:"a.ts",side:"after",line:2,severity:"P1",category:"security",message:"Mixed identity flow"},candidate=[text(JSON.stringify({summary:"Candidate",findings:[finding]})),stop],verification=[text(JSON.stringify({reproduced:true,summary:"Working helper reaches staged sink",trace:[{path:"helper.ts",side:"after",line:1,quote:"const source = request.id;",explanation:"Source"},{path:"a.ts",side:"after",line:2,quote:"return query(input);",explanation:"Sink"}]})),stop],h=harness({model:new ScriptedModel([candidate,candidate,verification])}),runtime=createCodeReviewRuntime({workspace,workspaceHash:"a".repeat(32),engine:h.engine,turns:h.store,store:createCodeReviewStore(h.db),allowed:()=>true,redact:text=>text,profile:async()=>({identity:"b".repeat(64),models:["p/one","p/two"]})});
 try{const run=await runtime.start({target:{kind:"staged",authorModels:[]},mode:"security",instructions:""});expect(await runtime.wait(run.id)).toMatchObject({state:"completed",verdict:"incomplete",findings:[{status:"unconfirmed",evidenceHashes:[]}]});}finally{await runtime.close();await h.engine.close();h.db.close();rmSync(workspace,{recursive:true,force:true});}
});

it.each([
 "source drift","Stop during admission","Core close during admission","profile drift during admission","profile drift during application","foreign request",
 "source drift in admission profile","source drift in application profile","source drift in late admission profile","source drift in late application profile",
] as const)("fences the triage provider on %s",async(scenario)=>{
 const workspace=realpathSync.native(mkdtempSync(join(tmpdir(),"review-triage-admission-")));
 const file=join(workspace,"a.ts");
 execFileSync("git",["init","-q",workspace]);writeFileSync(file,"const value = 42;\n");execFileSync("git",["-C",workspace,"add","--","a.ts"]);
 const response=[text(JSON.stringify({summary:"Through primary review",findings:[
  {path:"a.ts",line:1,severity:"P3",category:"maintainability",message:"First suggestion"},
  {path:"a.ts",line:1,severity:"P3",category:"maintainability",message:"Second suggestion"},
 ]})),stop];
 const h=harness({model:new ScriptedModel([response,response])});
 const prepare=Promise.withResolvers<void>(),planned=Promise.withResolvers<void>(),profile=Promise.withResolvers<void>();
 const sourceDriftInProfile=scenario.startsWith("source drift in "), application=scenario.includes("application"), lateProfile=scenario.includes("late");
 const changeSource=()=>{writeFileSync(file,"const value = 43;\n");execFileSync("git",["-C",workspace,"add","--","a.ts"]);};
 let entered:{request:ModelRequest;signal:AbortSignal}|undefined, holdProfile=false, dispatches=0, profileIdentity="e".repeat(64), changeOnSource=false;
 let watchProfile=false, sourceRead=false, profileHeld=false;
 const client=new ProviderModelClient({
  prepare:async(request,signal)=>{
   await runtime.validate(request,signal);
   if(!entered){
    entered={request,signal};
    await prepare.promise;
    try{await runtime.validate(request,signal);}
    finally{if(sourceDriftInProfile&&!application)watchProfile=false;}
   }
   return undefined;
  },
  model:()=>({
   specificationVersion:"v4",provider:"fixture",modelId:"cheap",supportedUrls:{},
   async doGenerate(){throw new Error("Expected streaming");},
   async doStream(){
    dispatches++;
    const answers={q0:{selected:"0",probabilities:{0:1,1:0,2:0,3:0}},q1:{selected:"3",probabilities:{0:0,1:0,2:0,3:1}},q2:{selected:"1",probabilities:{0:0,1:1}}};
    return {stream:new ReadableStream({start(controller){
     controller.enqueue({type:"text-delta",id:"t",delta:JSON.stringify({answers})});
     controller.enqueue({type:"finish",finishReason:{unified:"stop",raw:"stop"},usage:{
      inputTokens:{total:1,noCache:1,cacheRead:0,cacheWrite:0},outputTokens:{total:1,text:1,reasoning:0},
     }});
     controller.close();
    }})};
   },
  }),
 });
 const decisions=openDecisionStore(":memory:",{workspaceHash:"fixture"});
 decisions.configure({point:"review_triage",mode:"on",timeoutMs:5000,expectedRevision:0});
 const records=()=>decisions.list({point:"review_triage"}).records;
 const catalog=new Catalog({bundled:{version:1,providers:{p:{local:true}},models:{"p/cheap":{}}}});
 const service=createDecisionRuntime({store:decisions,catalog:()=>catalog,chain:()=>["p/cheap"],localOnly:()=>false,redact:text=>text,
  factory:{client:async()=>({ok:true,value:client})},
  onRecorded:record=>{
   if(!record.acted)return;
   if(scenario==="profile drift during application")changeOnSource=true;
   if(sourceDriftInProfile&&application)watchProfile=true;
  },
 });
 const runtime=createCodeReviewRuntime({workspace,workspaceHash:"fixture",engine:h.engine,turns:h.store,store:createCodeReviewStore(h.db),redact:text=>text,
  allowed:absolute=>{
   // The async Git capture has already read the diff and still needs to read its blobs.
   if(changeOnSource&&absolute===file){changeOnSource=false;profileIdentity="f".repeat(64);}
   if(watchProfile&&absolute===file)sourceRead=true;
   return true;
  },
  profile:async()=>{
   if(holdProfile||(watchProfile&&!profileHeld&&sourceRead===lateProfile)){
    profileHeld=true;planned.resolve();await profile.promise;
   }
   const identity=profileIdentity;
   return {identity,models:["p/one","p/two"],isCurrent:()=>profileIdentity===identity};
  },
  decisions:{advise:createDecisionAdvisor(service,{workspaceHash:"fixture",localOnly:()=>false}),localOnly:()=>false},
 });
 try {
  const result=await runtime.start({target:{kind:"staged",authorModels:[]},mode:"code",instructions:""});
  const reviewed=await runtime.wait(result.id);
  expect(reviewed).toMatchObject({state:"completed",verdict:"findings"});
  await expect.poll(()=>entered?.request.turnId).toBe(reviewed.groups[0]!.workers[0]!.turnId);
  const {request,signal}=entered!;
  await expect(runtime.validate({...request,model:"p/one",step:0},signal)).rejects.toThrow(/no longer active/);
  await expect(runtime.validate({...request,turnId:reviewed.groups[0]!.workers[1]!.turnId},signal)).rejects.toThrow(/no longer active/);
  await expect(runtime.validate({...request,sessionId:h.sessionId},signal)).rejects.toThrow(/owned worker/);
  await expect(runtime.validate({...request,tools:[{name:"read",description:"Read a file",inputSchema:{type:"object"}}]},signal)).rejects.toThrow(/no tools/);
  if(scenario==="foreign request"){
   const foreignSignal=new AbortController().signal;
   // Rebuild the public shape with the exact worker IDs and tools. Also try replaying the genuine request on a foreign signal.
   const foreign:ModelRequest=JSON.parse(JSON.stringify(request));
   for(const [candidate,transportSignal] of [[foreign,foreignSignal],[request,foreignSignal],[foreign,signal]] as const){
    const sent=client.stream(candidate,transportSignal)[Symbol.asyncIterator]();
    try{await expect(sent.next()).rejects.toThrow(/triage operation/);}
    finally{await sent.return?.();}
   }
   const otherBackend=new BuiltinDecisionBackend({identity:"other",local:true,open:async()=>({client,model:()=>"p/cheap"})});
   await expect(otherBackend.run({point:"monitor_trigger",state:"Fixture",questions:{trigger:{type:"yesno",instructions:"Trigger?"}}},{
    sessionId:request.sessionId,turnId:request.turnId,signal:foreignSignal,modelOperation:Symbol("other"),
   })).rejects.toThrow(/triage operation/);
   expect(dispatches).toBe(0);
   prepare.resolve();
   await expect.poll(async()=>(await runtime.list()).runs[0]).toHaveProperty("triage");
   expect(dispatches).toBe(1);
   expect(records()).toMatchObject([{acted:true,messageId:null}]);
   expect(await runtime.get(result.id)).toEqual(reviewed);
   return;
  }
  if(sourceDriftInProfile){
   if(!application)watchProfile=true;
   prepare.resolve();
   await expect.poll(async()=>profileHeld||!(await runtime.list()).triaging?.length).toBe(true);
   if(!profileHeld){
    // A synchronous fence after recapture has no model-setup wait for this race.
    expect(lateProfile).toBe(true);
    expect(dispatches).toBe(1);
    expect((await runtime.list()).runs[0]).toHaveProperty("triage");
    return;
   }
   changeSource();
   profile.resolve();
   await expect.poll(async()=>((await runtime.list()).triaging??[]).length).toBe(0);
   expect(dispatches).toBe(application?1:0);
   expect(records()).toMatchObject([{reason:"cancelled",acted:false}]);
   expect((await runtime.list()).runs[0]).not.toHaveProperty("triage");
   expect(await runtime.get(result.id)).toMatchObject({state:"stale",verdict:"incomplete"});
   return;
  }
  if(scenario==="source drift"){
   changeSource();
   prepare.resolve();
   await expect.poll(()=>records()[0]?.reason).toBe("cancelled");
   expect(await runtime.get(result.id)).toMatchObject({state:"stale",verdict:"incomplete"});
  }else if(scenario==="Stop during admission"||scenario==="Core close during admission"){
   holdProfile=true;
   prepare.resolve();
   await planned.promise;
   if(scenario==="Stop during admission")expect(await runtime.stop(result.id,reviewed.revision)).toEqual(reviewed);
   else await runtime.close();
   profile.resolve();
   expect(records()[0]?.reason).toBe("cancelled");
  }else{
   changeOnSource=scenario==="profile drift during admission";
   prepare.resolve();
   await expect.poll(async()=>((await runtime.list()).triaging??[]).length).toBe(0);
   expect(profileIdentity).toBe("f".repeat(64));
   expect(records()).toMatchObject([{reason:"cancelled",acted:false}]);
  }
  expect(dispatches).toBe(scenario==="profile drift during application"?1:0);
  expect((await runtime.list()).runs[0]).not.toHaveProperty("triage");
  await expect(runtime.validate(request,new AbortController().signal)).rejects.toThrow(/no longer active|changed/);
 } finally { prepare.resolve();profile.resolve();await runtime.close();service.close();decisions.close();await h.engine.close();h.db.close();rmSync(workspace,{recursive:true,force:true}); }
});
