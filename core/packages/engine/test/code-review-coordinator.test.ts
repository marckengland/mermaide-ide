import { afterEach,expect,it } from "vitest";
import { createCodeReviewStore } from "@mermaide/storage";
import { CodeReviewPage,SessionId,TurnId,type CodeReviewWorker,type CodeReviewTarget } from "@mermaide/protocol";
import { harness } from "./support/scripted.ts";
import { CodeReviewCoordinator,type ReviewCapture } from "../src/review-agent/coordinator.ts";
import { DecisionService } from "../src/decisions/service.ts";
import type { DecisionAdvisor } from "../src/decisions/advice.ts";
import type { DecisionBackend, DecisionLog, DecisionMode, DecisionRequest } from "../src/decisions/types.ts";
const cleanup:(()=>Promise<void>)[]=[];afterEach(async()=>{for(const close of cleanup.splice(0).reverse())await close();});
function fixture(replies:readonly string[],options:{authors?:string[];models?:string[];hold?:boolean;advisor?:DecisionAdvisor;localOnly?:()=>boolean;holdValidation?:()=>Promise<void>}={}){
 const h=harness({}),store=createCodeReviewStore(h.db);let current=true,sequence=0,profileIdentity="e".repeat(64);const workers:CodeReviewWorker[]=[],signals:AbortSignal[]=[];
 const capture:ReviewCapture={sessionId:h.sessionId,sourceHash:"b".repeat(64),authors:options.authors??["p/author"],files:[{path:"src/a.ts",status:"modified",binary:false,additions:1,deletions:1,hunks:[{id:"h_00000000000000000000",whole:false,oldStart:1,oldLines:2,newStart:1,newLines:2,lines:[" const input = request.id;","-return safeQuery(input);","+return query(input);"]}]}],metadata:[{path:"src/a.ts",status:"modified",beforeHash:"c".repeat(64),afterHash:"d".repeat(64),beforeLines:2,afterLines:2}],frames:{"src/a.ts":{before:"const input = request.id;\nreturn safeQuery(input);",after:"const input = request.id;\nreturn query(input);"}},skipped:[],graph:"unavailable"};
 const coordinator=new CodeReviewCoordinator({store,capture:async()=>capture,current:async()=>{await options.holdValidation?.();return current;},profile:async()=>{
  const identity=profileIdentity;
  return {identity,models:options.models??["p/author","p/reviewer","p/verifier"],isCurrent:()=>profileIdentity===identity};
 },readEvidence:async(path,side)=>path==="src/a.ts"?{content:capture.frames[path]![side]??"",hash:side==="after"?"d".repeat(64):"c".repeat(64)}:undefined,redact:text=>text.replaceAll("private-canary","[REDACTED]"),...(options.advisor?{decisions:{advise:options.advisor,localOnly:options.localOnly??(()=>false)}}:{}),worker:(input,signal)=>{signals.push(signal);const i=sequence++,worker={sessionId:SessionId.parse("ses_"+String(i+2).padStart(26,"0")),turnId:TurnId.parse("trn_"+String(i+2).padStart(26,"0")),model:input.model,agent:input.agent};workers.push(worker);return{worker,result:options.hold?new Promise<string>(resolve=>{signal.addEventListener("abort",()=>resolve("{}"),{once:true});}):Promise.resolve(replies[i]??"{}")};}});
 cleanup.push(async()=>{await coordinator.close();await h.engine.close();h.db.close();});return{coordinator,store,target:{kind:"session",sessionId:h.sessionId} as CodeReviewTarget,workers,signals,change:()=>{current=false;},changeProfile:()=>{profileIdentity="f".repeat(64);}};
}
const clean=JSON.stringify({summary:"No actionable issues",findings:[]});
it("pins a non-author reviewer in its own child session and deduplicates a retried operation",async()=>{
 const h=fixture([clean]);const started=await h.coordinator.start({target:h.target,mode:"code",instructions:"",operationKey:"same"});const ended=await h.coordinator.wait(started.id);expect(ended).toMatchObject({state:"completed",verdict:"passed",reviewers:["p/reviewer"]});expect(h.workers).toHaveLength(1);expect(h.workers[0]?.model).not.toBe("p/author");expect((await h.coordinator.start({target:h.target,mode:"code",instructions:"",operationKey:"same"})).id).toBe(started.id);expect(h.workers).toHaveLength(1);
});
it("needs two isolated model reviews when authorship is unknown",async()=>{const h=fixture([clean,clean],{authors:[],models:["p/one","p/two"]});const run=await h.coordinator.start({target:h.target,mode:"code",instructions:""});expect(await h.coordinator.wait(run.id)).toMatchObject({verdict:"passed",reviewers:["p/one","p/two"]});expect(new Set(h.workers.map(w=>w.sessionId)).size).toBe(2);});
it("only confirms a security finding after an independent checked source trace and redacts persisted text",async()=>{
 const finding={path:"src/a.ts",side:"after",line:2,severity:"P1",category:"security",message:"Unsafe query private-canary"};
 const trace={reproduced:true,summary:"Input reaches the sink",trace:[{path:"src/a.ts",side:"after",line:1,quote:"const input = request.id;",explanation:"Source"},{path:"src/a.ts",side:"after",line:2,quote:"return query(input);",explanation:"Sink"}]};
 const h=fixture([JSON.stringify({summary:"Issue",findings:[finding]}),JSON.stringify(trace)]);const run=await h.coordinator.start({target:h.target,mode:"security",instructions:""}),ended=await h.coordinator.wait(run.id);expect(ended).toMatchObject({state:"completed",verdict:"findings",findings:[{status:"confirmed",verifier:"p/verifier",message:"Unsafe query [REDACTED]"}]});expect(h.workers.map(w=>w.agent)).toEqual(["review","security-verifier"]);expect(new Set(h.workers.map(w=>w.sessionId)).size).toBe(2);expect(JSON.stringify(h.store.get(run.id))).not.toContain("private-canary");
});
it("keeps unsupported security assertions unconfirmed and never calls them a passing review",async()=>{
 const h=fixture([JSON.stringify({summary:"Issue",findings:[{path:"src/a.ts",line:2,severity:"P1",category:"security",message:"Risk"}]}),JSON.stringify({reproduced:true,summary:"Trust me",trace:[]})]);const run=await h.coordinator.start({target:h.target,mode:"security",instructions:""});expect(await h.coordinator.wait(run.id)).toMatchObject({verdict:"incomplete",findings:[{status:"unconfirmed"}]});
});
it("marks source drift and malformed group results incomplete",async()=>{
 const malformed=fixture(["not json"]),run=await malformed.coordinator.start({target:malformed.target,mode:"code",instructions:""});expect(await malformed.coordinator.wait(run.id)).toMatchObject({state:"failed",verdict:"incomplete"});const stale=fixture([clean]);const pending=await stale.coordinator.start({target:stale.target,mode:"code",instructions:""});await stale.coordinator.wait(pending.id);stale.change();expect(await stale.coordinator.get(pending.id)).toMatchObject({state:"stale",verdict:"incomplete"});
});
it("stops its exact owned run and prevents shutdown from leaving model work active",async()=>{const h=fixture([],{hold:true});const started=await h.coordinator.start({target:h.target,mode:"code",instructions:""});await expect.poll(()=>h.workers.length).toBe(1);const current=h.store.get(started.id)!;expect(await h.coordinator.stop(started.id,current.revision)).toMatchObject({state:"stopped",verdict:"incomplete"});expect(h.signals[0]?.aborted).toBe(true);});
it("retains the highest duplicate severity across independent reviewers",async()=>{
 const candidate={path:"src/a.ts",line:2,severity:"P3",category:"correctness",message:"Same finding"};const h=fixture([JSON.stringify({summary:"Advice",findings:[candidate]}),JSON.stringify({summary:"Blocker",findings:[{...candidate,severity:"P1"}]})],{authors:[],models:["p/one","p/two"]});const run=await h.coordinator.start({target:h.target,mode:"code",instructions:""});expect(await h.coordinator.wait(run.id)).toMatchObject({findings:[{severity:"P1",reviewers:["p/one","p/two"]}]});
});
it("requires independent evidence for every security-mode candidate regardless of its category",async()=>{
 const h=fixture([JSON.stringify({summary:"Candidate",findings:[{path:"src/a.ts",line:2,severity:"P1",category:"correctness",message:"Security-mode flow"}]}),JSON.stringify({reproduced:true,summary:"Unsupported",trace:[]})]);const run=await h.coordinator.start({target:h.target,mode:"security",instructions:""});expect(await h.coordinator.wait(run.id)).toMatchObject({verdict:"incomplete",findings:[{status:"unconfirmed"}]});expect(h.workers.map(w=>w.agent)).toEqual(["review","security-verifier"]);
});
it("aborts a started worker if persisting its identity fails",async()=>{
 const h=fixture([],{hold:true}),put=h.store.put;let fail=true;h.store.put=(run,...rest)=>{if(fail&&run.groups.some(g=>g.workers.length)){fail=false;throw new Error("Injected receipt write failure");}return put(run,...rest);};const run=await h.coordinator.start({target:h.target,mode:"code",instructions:""});expect(await h.coordinator.wait(run.id)).toMatchObject({state:"failed",verdict:"incomplete"});expect(h.signals[0]?.aborted).toBe(true);
});
it("cancels an operation before a late start can dispatch any review workers",async()=>{
 const h=fixture([clean]),key="cancelled-before-start",id="rev_"+(await import("../src/review-agent/grouping.ts")).reviewHash({operationKey:key}).slice(0,32);
 expect(await h.coordinator.cancelOperation(id,key)).toEqual({cancelled:true,id});await expect(h.coordinator.start({target:h.target,mode:"code",instructions:"",operationKey:key})).rejects.toBeDefined();expect(h.workers).toHaveLength(0);
});
it("cancels the exact live operation without a racy revision lookup",async()=>{
 const h=fixture([],{hold:true}),key="cancel-owned-live",run=await h.coordinator.start({target:h.target,mode:"code",instructions:"",operationKey:key});await expect.poll(()=>h.workers.length).toBe(1);expect(await h.coordinator.cancelOperation(run.id,key)).toEqual({cancelled:true,id:run.id});expect(h.signals[0]?.aborted).toBe(true);expect(await h.coordinator.get(run.id)).toMatchObject({state:"stopped",verdict:"incomplete"});await expect(h.coordinator.cancelOperation(run.id,"another-operation")).rejects.toThrow();
});
it("lists saved bounded history without recapturing each historical source",async()=>{
 const h=harness({}),store=createCodeReviewStore(h.db);let captures=0;const coordinator=new CodeReviewCoordinator({store,capture:async()=>({sessionId:h.sessionId,sourceHash:"a".repeat(64),authors:[],files:[],metadata:[],frames:{},skipped:[],graph:"unavailable"}),current:async()=>{captures++;return true;},profile:async()=>({identity:"b".repeat(64),models:[]}),worker:()=>{throw new Error("No changed files");},readEvidence:async()=>undefined,redact:text=>text});cleanup.push(async()=>{await coordinator.close();await h.engine.close();h.db.close();});
 for(let i=0;i<12;i++)await coordinator.start({target:{kind:"session",sessionId:h.sessionId},mode:"code",instructions:""});captures=0;const page=await coordinator.list();expect(captures).toBe(0);expect(page).toMatchObject({currentness:"unchecked",truncated:true});expect(page.runs).toHaveLength(10);
});
it("enforces the server deadline even when a CLI disappears",async()=>{
 const h=fixture([],{hold:true}),run=await h.coordinator.start({target:h.target,mode:"code",instructions:"",timeoutSeconds:1});expect(await h.coordinator.wait(run.id)).toMatchObject({state:"stopped",verdict:"incomplete"});expect(h.signals[0]?.aborted).toBe(true);
});

const first = { path: "src/a.ts", side: "after", line: 2, severity: "P3", category: "correctness", message: "First finding private-canary" };
const second = { ...first, message: "Another description of the first issue" };
const unrelated = { ...first, side: "before", message: "An unrelated issue on the removed line" };
const triageFindings = JSON.stringify({ summary: "Review candidates", findings: [first, second, unrelated] });

function triageAnswer(request: DecisionRequest, lowConfidence = false) {
 const answers = Object.fromEntries(Object.entries(request.questions).map(([key, question]) => [
  key,
  question.type === "score"
   ? { type: "score", probabilities: lowConfidence ? { 0: .25, 1: .25, 2: .25, 3: .25 } : { 0: key==="severity_1"?1:0, 1: key==="severity_3"?1:0, 2: 0, 3: key==="severity_2"?1:0 } }
   : { type: "noul", noul: 1 },
 ]));
 return { model: "fixture/triage", response: { answers } };
}

function triageService(options: { mode?: DecisionMode; timeoutMs?: number; run: DecisionBackend["run"]; local?: boolean; rejectFails?: boolean; onRecord?: (row:DecisionLog)=>void }) {
 const records: DecisionLog[] = [], rejected: string[] = [], scopes: AbortSignal[] = [];
 const service = new DecisionService({
  settings: () => ({ mode: options.mode??"on", timeoutMs: options.timeoutMs??1000 }),
  backend: () => ({ id: "fixture", identity: "review", local: options.local??true, run: options.run }),
  record: row => { records.push(row); options.onRecord?.(row); },
  reject: (_id, reason) => { rejected.push(reason); if(options.rejectFails)throw new Error("Decision rejection storage unavailable"); },
  redact: text => text.replaceAll("private-canary", "[REDACTED]"),
 });
 cleanup.push(async()=>{service.close();});
 const advisor: DecisionAdvisor = (request, context) => {
  if(context.cacheScope)scopes.push(context.cacheScope);
  return service.decide(request, { ...context, workspaceHash: "fixture", localOnly: context.localOnly??false });
 };
 return { advisor, records, rejected, scopes };
}

it("publishes late advisory ranking and duplicates while preserving the exact findings and review authority", async()=>{
 const dispatched=Promise.withResolvers<void>(), release=Promise.withResolvers<void>();
 const decision=triageService({run:async(request)=>{
  expect(JSON.stringify(request.state)).toContain("[REDACTED]");
  expect(JSON.stringify(request.state)).not.toContain("private-canary");
  dispatched.resolve(); await release.promise; return triageAnswer(request);
 }});
 const h=fixture([triageFindings],{advisor:decision.advisor});
 const run=await h.coordinator.start({target:h.target,mode:"code",instructions:""});
 const before=await h.coordinator.wait(run.id);
 expect(before).toMatchObject({state:"completed",verdict:"findings",findings:[{severity:"P3",status:"confirmed"},{severity:"P3",status:"confirmed"},{severity:"P3",status:"confirmed"}]});
 expect(before).not.toHaveProperty("triage");
 const [a,b,c]=before.findings;
 expect((await h.coordinator.list()).triaging).toEqual([run.id]);
 await dispatched.promise;
 release.resolve();
 await expect.poll(async()=>(await h.coordinator.list()).runs[0] as {triage?:unknown}).toMatchObject({triage:{
  order:[b!.id,c!.id,a!.id], duplicates:[{findingId:b!.id,duplicateOf:a!.id}],
 }});
 const after=await h.coordinator.get(run.id);
 expect(after).toEqual(before);
 expect(h.store.get(run.id)).toEqual(before);
 expect((await h.coordinator.list()).triaging??[]).toEqual([]);
 expect(decision.scopes).toHaveLength(1);
 expect(decision.scopes[0]!.aborted).toBe(true);
 expect(decision.records).toMatchObject([{point:"review_triage",acted:true,sessionId:h.workers[0]!.sessionId,turnId:h.workers[0]!.turnId,messageId:null}]);
 expect(JSON.stringify(decision.records)).not.toContain(first.message.replace("private-canary","[REDACTED]"));
 expect(decision.records[0]).not.toHaveProperty("settingsKnown");
 await h.coordinator.close();
 expect((await h.coordinator.list()).runs).toEqual([before]);
});

it.each(["off","shadow","timeout","low_confidence","error","invalid"] as const)("keeps deterministic results when review advice falls back with %s",async(reason)=>{
 let calls=0;
 const decision=triageService({
  mode:reason==="off"||reason==="shadow"?reason:"on",timeoutMs:reason==="timeout"?25:1000,
  run:async(request)=>{
   calls++;
   if(reason==="timeout")return new Promise(()=>{});
   if(reason==="error")throw new Error("Unavailable.");
   const reply=triageAnswer(request,reason==="low_confidence");
   if(reason==="invalid")Object.assign(reply.response.answers,{duplicate_1:{type:"noul",noul:1},duplicate_3:{type:"noul",noul:1}});
   return reply;
  },
 });
 const h=fixture([triageFindings],{advisor:decision.advisor}),run=await h.coordinator.start({target:h.target,mode:"code",instructions:""});
 const reviewed=await h.coordinator.wait(run.id);
 await expect.poll(()=>decision.records[0]?.reason).toBe(reason);
 expect(calls).toBe(reason==="off"?0:1);
 expect(h.store.get(run.id)).toEqual(reviewed);
 expect(reviewed.findings.map(finding=>finding.message)).toEqual(["First finding [REDACTED]",second.message,unrelated.message]);
});

it.each(["source","findings","locality","late locality","rejection storage"] as const)("rejects advisory display when %s changes",async(change)=>{
 const dispatched=Promise.withResolvers<void>(), release=Promise.withResolvers<void>();
 let local=false;
 const decision=triageService({local:false,rejectFails:change==="rejection storage",onRecord:()=>{if(change==="late locality")local=true;},run:async(request)=>{
  dispatched.resolve(); await release.promise; return triageAnswer(request);
 }});
 const h=fixture([triageFindings],{advisor:decision.advisor,localOnly:()=>local});
 const run=await h.coordinator.start({target:h.target,mode:"code",instructions:""});
 const reviewed=await h.coordinator.wait(run.id);
 await dispatched.promise;
 if(change==="findings")h.store.put({...reviewed,revision:reviewed.revision+1,findings:reviewed.findings.slice(1)});
 if(change==="source"||change==="rejection storage")h.change();
 if(change==="locality")local=true;
 release.resolve();
 await expect.poll(()=>decision.records.length).toBe(1);
 await expect.poll(async()=>((await h.coordinator.list()).triaging??[]).length).toBe(0);
 expect(decision.rejected).toEqual(change==="locality"||change==="findings"?[]:[change==="late locality"?"local_only":"cancelled"]);
 expect(change==="locality"||change==="findings"?decision.records[0]!.reason:decision.records[0]!.acted).toBe(change==="locality"?"local_only":change==="findings"?"cancelled":true);
 expect(h.store.get(run.id)).toMatchObject({state:"completed",verdict:"findings"});
 expect((await h.coordinator.list()).runs[0]).not.toHaveProperty("triage");
 if(change==="source")expect(await h.coordinator.get(run.id)).toMatchObject({state:"stale",verdict:"incomplete"});
});

it("starts triage alongside the final primary source check and publishes only after the review settles",async()=>{
 let validations=0;
 const dispatched=Promise.withResolvers<void>(), primary=Promise.withResolvers<void>();
 const decision=triageService({run:async request=>{dispatched.resolve();return triageAnswer(request);}});
 const h=fixture([triageFindings],{advisor:decision.advisor,holdValidation:()=>++validations===3?primary.promise:Promise.resolve()});
 const run=await h.coordinator.start({target:h.target,mode:"code",instructions:""});
 try {
  await dispatched.promise;
  expect(h.store.get(run.id)?.state).toBe("running");
  expect((await h.coordinator.list()).runs[0]).not.toHaveProperty("triage");
 }finally{primary.resolve();}
 expect(await h.coordinator.wait(run.id)).toMatchObject({state:"completed",verdict:"findings"});
 await expect.poll(async()=>(await h.coordinator.list()).runs[0]).toHaveProperty("triage");
});

it("rejects a retained answer after the profile changes during held source recapture",async()=>{
 const reply=Promise.withResolvers<void>(), recaptured=Promise.withResolvers<void>(), source=Promise.withResolvers<void>();
 let holdSource=false;
 const decision=triageService({run:async request=>{await reply.promise;return triageAnswer(request);}});
 const h=fixture([triageFindings],{advisor:decision.advisor,holdValidation:async()=>{
  if(holdSource){recaptured.resolve();await source.promise;}
 }});
 const run=await h.coordinator.start({target:h.target,mode:"code",instructions:""});
 const reviewed=await h.coordinator.wait(run.id);
 try{
  holdSource=true;
  reply.resolve();
  await recaptured.promise;
  h.changeProfile();
 }finally{source.resolve();}
 await expect.poll(()=>decision.rejected).toEqual(["cancelled"]);
 expect((await h.coordinator.list()).runs).toEqual([reviewed]);
 expect(h.store.get(run.id)).toEqual(reviewed);
});

it("caps the decision payload for large, escape-heavy results and retains every original finding",async()=>{
 const many=Array.from({length:50},(_,i)=>({...first,message:`Finding ${i} `+"\0".repeat(600)}));
 const dispatched=Promise.withResolvers<DecisionRequest>();
 const decision=triageService({run:async request=>{dispatched.resolve(request);return triageAnswer(request,true);}});
 const h=fixture([JSON.stringify({summary:"Large review",findings:many})],{advisor:decision.advisor});
 const run=await h.coordinator.start({target:h.target,mode:"code",instructions:""});
 expect((await h.coordinator.wait(run.id)).findings).toHaveLength(50);
 const sent=await dispatched.promise;
 expect(JSON.stringify(sent.state).length).toBeLessThanOrEqual(16_000);
 expect(Object.keys(sent.questions).length).toBeLessThanOrEqual(20);
 expect(JSON.stringify(sent.state)).toContain("Finding 0");
 expect(JSON.stringify(sent.state)).not.toContain("Finding 49");
});

it("bounds pending triage across a burst of completed primary reviews",async()=>{
 const entered: AbortSignal[]=[];
 const decision=triageService({run:async(_request,owner)=>{entered.push(owner.signal);return new Promise(()=>{});}});
 const h=fixture(Array<string>(6).fill(triageFindings),{advisor:decision.advisor});
 const ids: string[]=[];
 for(let i=0;i<6;i++){
  const run=await h.coordinator.start({target:h.target,mode:"code",instructions:""});
  ids.push(run.id);
  expect(await h.coordinator.wait(run.id)).toMatchObject({state:"completed",verdict:"findings"});
 }
 const history=CodeReviewPage.parse(await h.coordinator.list());
 expect(new Set(history.triaging)).toEqual(new Set(ids.slice(0,4)));
 expect(history.runs).toHaveLength(6);
 expect(history.runs.every(run=>run.findings.length===3)).toBe(true);
 await h.coordinator.close();
 expect(entered).toHaveLength(4);
 expect(entered.every(signal=>signal.aborted)).toBe(true);
 expect((await h.coordinator.list()).triaging??[]).toEqual([]);
});

it.each(["stop","cancel","close"] as const)("drains owned triage when an accepted %s follows primary review completion",async(action)=>{
 const dispatched=Promise.withResolvers<AbortSignal>(), release=Promise.withResolvers<void>();
 const decision=triageService({run:async(request,owner)=>{dispatched.resolve(owner.signal);await release.promise;return triageAnswer(request);}});
 const h=fixture([triageFindings],{advisor:decision.advisor}),operationKey=`triage-${action}`;
 const run=await h.coordinator.start({target:h.target,mode:"code",instructions:"",operationKey});
 const reviewed=await h.coordinator.wait(run.id),signal=await dispatched.promise;
 expect(h.coordinator.busy).toBe(true);
 if(action==="stop")expect(await h.coordinator.stop(run.id,reviewed.revision)).toEqual(reviewed);
 else if(action==="cancel")await h.coordinator.cancelOperation(run.id,operationKey);
 else await Promise.all([h.coordinator.close(),h.coordinator.close()]);
 expect(signal.aborted).toBe(true);
 expect(h.coordinator.busy).toBe(false);
 expect(decision.records).toMatchObject([{reason:"cancelled",acted:false}]);
 release.resolve();
 expect(h.store.get(run.id)).toEqual(reviewed);
});
