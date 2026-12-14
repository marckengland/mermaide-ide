import {mkdtempSync,realpathSync,rmSync} from 'node:fs';import {tmpdir} from 'node:os';import {join} from 'node:path';import {afterEach,expect,it} from 'vitest';
import {DecisionService, EventBus, type DecisionAdvisor, type DecisionLog} from '@mermaide/engine';import {createDecisionAdvisor} from "../../src/decision-runtime.ts";import {attachLessonEvents} from '../../src/memory/events.ts';
import {SessionId,TurnId} from '@mermaide/protocol';import {MemoryStore} from '../../src/memory/store.ts';import {createMemoryRuntime,memorySourceIdentity,type MemorySource} from '../../src/memory/runtime.ts';
const cleanups:(()=>void)[]=[];afterEach(()=>{for(const close of cleanups.splice(0))close();});
function fixture(advisor?: DecisionAdvisor, draft?: (owner?: { signal: AbortSignal; beforeDispatch(): void }) => Promise<void>){const root=realpathSync(mkdtempSync(join(tmpdir(),'lesson-runtime-'))),store=new MemoryStore({configDir:join(root,'config'),dataDir:join(root,'data'),repo:'repo-a',hasSecrets:text=>text.includes('PRIVATE_CANARY')});cleanups.push(()=>{store.close();rmSync(root,{recursive:true,force:true});});const session=SessionId.parse('ses_00000000000000000000000001');const sources:MemorySource[]=[{sessionId:session,turnId:TurnId.parse('trn_00000000000000000000000001'),state:'completed',model:'local/model',prompt:'Compile TypeScript.',reply:'I retried without inspecting errors.'},{sessionId:session,turnId:TurnId.parse('trn_00000000000000000000000002'),state:'completed',model:'local/model',prompt:'No, inspect the actual compiler error first.',reply:'I inspected and fixed it.'}];let calls=0,detects=0,correction=true,during=()=>{},secret=false,gate:Promise<void>|null=null;
const runtime=createMemoryRuntime({store,source:(sessionId,turnId)=>{const source=sources.find(row=>row.sessionId===sessionId&&(!turnId||row.turnId===turnId))!;if(!source)throw Error('No source');return {...source};},history:()=>sources.map(row=>({...row})),correctionMessage:source=>`${source.turnId}:2`,decisions:advisor??(async request=>{detects++;during();if(gate)await gate;return {id:null,point:request.point,mode:"on",prediction:null,effective:{correction},provenance:{},reason:null,acted:correction,latencyMs:0,cached:false};}),redact:value=>value,draft:async(_source,_prompt,owner)=>{calls++;during();if(draft)await draft(owner);return {text:JSON.stringify({content:secret?'PRIVATE_CANARY':'Inspect TypeScript errors before retrying.',evidence:['Explicit source.'],strength:0.9,applicability:'When compilation fails.',action:'Inspect the actual compiler error.',verificationMethod:'Read the error and rerun the compiler.'}),redacted:false};},changed:()=>{}});return {store,runtime,sources,session,calls:()=>calls,detects:()=>detects,holdDetection:()=>{let release!:()=>void;gate=new Promise<void>(resolve=>{release=resolve;});return ()=>{gate=null;release();};},setCorrection:(value:boolean)=>{correction=value;},setDuring:(fn:()=>void)=>{during=fn;},secret:()=>{secret=true;}};}
it('defaults to no automatic calls, then proposes one inactive correction lesson only when opted in and detected',async()=>{const h=fixture(),source=h.sources[1]!;await h.runtime.observe(source);expect(h.calls()).toBe(0);h.runtime.configure({enabled:true,autoLessons:true,byteBudget:8192,topK:20});await h.runtime.observe(source);await h.runtime.observe(source);expect(h.detects()).toBe(1);expect(h.calls()).toBe(1);expect(h.store.list().entries).toHaveLength(1);expect(h.store.list().entries[0]).toMatchObject({status:'proposed',draft:{kind:'lesson',lesson:{trigger:'correction',source:{turnId:source.turnId}}}});expect(h.store.recall('TypeScript').entries).toEqual([]);});
it('keeps unknown correction decisions and silence from fabricating success or model drafts',async()=>{const h=fixture();h.runtime.configure({enabled:true,autoLessons:true,byteBudget:8192,topK:20});h.setCorrection(false);await h.runtime.observe(h.sources[1]!);expect(h.calls()).toBe(0);expect(h.store.outcome(h.session,h.sources[1]!.turnId)).toBeNull();expect(h.store.list().entries).toEqual([]);});
it('proposes a fixed-failure lesson only after explicit acceptance with verification, never from completion alone',async()=>{const h=fixture(),failed=h.sources[0]!,fixed=h.sources[1]!;failed.state='failed';h.runtime.configure({enabled:true,autoLessons:true,byteBudget:8192,topK:20});h.setCorrection(false);await h.runtime.observe(failed);await h.runtime.observe(fixed);expect(h.calls()).toBe(0);await h.runtime.outcome({sessionId:h.session,turnId:fixed.turnId,outcome:'accepted',expectedRevision:0,verificationMethod:'Reran the compiler successfully.',evidence:['User verified compiler exit zero.'],resolvesTurnId:failed.turnId});expect(h.calls()).toBe(1);expect(h.store.list().entries[0]?.draft?.lesson).toMatchObject({trigger:'fixed-failure',source:{failureTurnId:failed.turnId,outcomeRevision:1}});});
it('discards asynchronous correction/draft results after source changes or memory is disabled',async()=>{const h=fixture();h.runtime.configure({enabled:true,autoLessons:true,byteBudget:8192,topK:20});h.setDuring(()=>{h.sources[1]!.prompt='Different source';});await h.runtime.observe({...h.sources[1]!});expect(h.calls()).toBe(0);expect(h.store.list().entries).toEqual([]);});
it('rejects secret-bearing automatic proposals and never approves a generated lesson',async()=>{const h=fixture();h.runtime.configure({enabled:true,autoLessons:true,byteBudget:8192,topK:20});h.secret();await h.runtime.observe(h.sources[1]!);expect(h.calls()).toBe(1);expect(h.store.list().entries).toEqual([]);});
it('refuses accepting failed or foreign turns and requires a current source digest for direct lesson proposals',async()=>{const h=fixture();h.sources[1]!.state='failed';await expect(h.runtime.outcome({sessionId:h.session,turnId:h.sources[1]!.turnId,outcome:'accepted',expectedRevision:0,verificationMethod:'A claim',evidence:['A claim']})).rejects.toThrow(/completed|failed/i);expect(h.store.outcome(h.session,h.sources[1]!.turnId)).toBeNull();});
it('supports an explicit cheap lesson draft without enabling background proposals and keeps global approval separate',async()=>{const h=fixture();h.runtime.configure({enabled:true,autoLessons:false,byteBudget:8192,topK:20});const item=await h.runtime.draft({sessionId:h.session,scope:'global',kind:'lesson',lessonTrigger:'correction',instruction:'Remember this correction.',verified:false});expect(item).toMatchObject({status:'proposed',draft:{scope:'global',kind:'lesson',lesson:{applicability:'When compilation fails.'}}});expect(h.calls()).toBe(1);expect(h.detects()).toBe(0);expect(()=>h.store.review(item.id,{revision:item.revision,digest:item.digest,decision:'approve',allowGlobal:false})).toThrow(/global/i);});
it('does not infer that acceptance of unrelated later work resolved an earlier failure',async()=>{const h=fixture();h.sources[0]!.state='failed';h.runtime.configure({enabled:true,autoLessons:true,byteBudget:8192,topK:20});h.setCorrection(false);await h.runtime.observe(h.sources[0]!);await h.runtime.outcome({sessionId:h.session,turnId:h.sources[1]!.turnId,outcome:'accepted',expectedRevision:0,verificationMethod:'Verified an unrelated change.',evidence:['User accepted the unrelated work.']});expect(h.calls()).toBe(0);expect(h.store.list().entries).toEqual([]);});
it('does not start a cheap draft when the source is explicitly reopened during awaited correction detection',async()=>{const h=fixture();h.runtime.configure({enabled:true,autoLessons:true,byteBudget:8192,topK:20});h.setDuring(()=>{h.store.recordOutcome({sessionId:h.session,turnId:h.sources[1]!.turnId,outcome:'reopened',expectedRevision:0,verificationMethod:'User reopened the work.',evidence:['The issue remains.'],sourceDigest:memorySourceIdentity(h.sources[1]!)});});await h.runtime.observe(h.sources[1]!);expect(h.calls()).toBe(0);expect(h.store.list().entries).toEqual([]);});

it('drains explicit fix acceptance received while correction detection is still active',async()=>{const h=fixture();h.sources[0]!.state='failed';h.runtime.configure({enabled:true,autoLessons:true,byteBudget:8192,topK:20});await h.runtime.observe(h.sources[0]!);h.setCorrection(false);const release=h.holdDetection(),pending=h.runtime.observe(h.sources[1]!);await Promise.resolve();await h.runtime.outcome({sessionId:h.session,turnId:h.sources[1]!.turnId,outcome:'accepted',resolvesTurnId:h.sources[0]!.turnId,expectedRevision:0,verificationMethod:'Reran the compiler.',evidence:['Compiler exit zero.']});release();await pending;expect(h.calls()).toBe(1);expect(h.store.list().entries[0]?.draft?.lesson?.trigger).toBe('fixed-failure');});

it("releases completed correction scopes so later sources can still propose an inactive lesson", async () => {
 const rows: DecisionLog[] = [];
 const decisions = new DecisionService({
  settings: () => ({ mode: "on" }), redact: value => value, record: row => { rows.push(row); },
  backend: () => ({ id: "fixture", identity: "fixture", local: true, run: async () => ({ model: "local/model", response: { answers: { correction: { type: "yesno", probabilities: { true: 0.95, false: 0.05 } } } } }) }),
 });
 const h = fixture(createDecisionAdvisor(decisions, { workspaceHash: "repo-a", localOnly: () => true }));
 h.runtime.configure({ enabled: true, autoLessons: true, byteBudget: 8192, topK: 20 });
 try {
  for (let index = 0; index < 129; index++) {
   const source = { ...h.sources[1]!, turnId: TurnId.parse("trn_" + String(index + 2).padStart(26, "0")), prompt: "No, inspect the actual compiler error first. " + index };
   h.sources[1] = source;
   await h.runtime.observe(source);
  }
  const source = h.sources[1]!;
  expect(rows.at(-1)).toMatchObject({ sessionId: source.sessionId, turnId: source.turnId, messageId: `${source.turnId}:2`, acted: true });
  expect(rows).toHaveLength(129);
  const item = h.store.list().entries.find(entry => entry.draft?.lesson?.source.turnId === source.turnId)!;
  expect(item).toMatchObject({ status: "proposed", draft: { scope: "repo", lesson: { trigger: "correction" } } });
  expect(h.store.outcome(source.sessionId, source.turnId)).toBeNull();
  expect(h.store.recall("TypeScript").entries).toEqual([]);
  h.runtime.review(item.id, { revision: item.revision, digest: item.digest, decision: "approve", allowGlobal: false });
  expect(h.store.recall("TypeScript").entries.map(entry => entry.id)).toEqual([item.id]);
 } finally { decisions.close(); }
});

it("cancels an in-flight correction when the owning session stops", async () => {
 let dispatched!: (signal: AbortSignal) => void;
 let respond!: () => void;
 const started = new Promise<AbortSignal>(resolve => { dispatched = resolve; });
 const blocked = new Promise<void>(resolve => { respond = resolve; });
 const decisions = new DecisionService({
  settings: () => ({ mode: "on" }), redact: value => value, record: () => {},
  backend: () => ({ id: "fixture", identity: "fixture", local: true, run: async (_request, { signal }) => {
   dispatched(signal);
   await blocked;
   return { model: "local/model", response: { answers: { correction: { type: "yesno", probabilities: { true: 0.95, false: 0.05 } } } } };
  } }),
 });
 const h = fixture(createDecisionAdvisor(decisions, { workspaceHash: "repo-a", localOnly: () => true }));
 h.runtime.configure({ enabled: true, autoLessons: true, byteBudget: 8192, topK: 20 });
 const events = new EventBus({ capacity: 10, clock: Date.now });
 const off = attachLessonEvents(events, h.runtime, () => h.sources[1]!, () => h.sources);
 const pending = h.runtime.observe(h.sources[1]!);
 try {
  const signal = await started;
  events.emit({ type: "turn.state", data: { sessionId: h.session, turnId: h.sources[1]!.turnId, from: "calling_model", to: "interrupted", step: 1, reason: "Aborted by user" } });
  expect(signal.aborted).toBe(true);
  await pending;
  expect(h.calls()).toBe(0);
  expect(h.store.list().entries).toEqual([]);
 } finally { respond(); await pending; off(); decisions.close(); }
});

it("rejects a correction receipt when Core close cancels the later proposal draft", async () => {
 const { promise: started, resolve: reportDraft } = Promise.withResolvers<AbortSignal>();
 const rejected: string[] = [];
 const decisions = new DecisionService({
  settings: () => ({ mode: "on" }), redact: value => value, record: () => {},
  reject: (_id, reason) => { rejected.push(reason); },
  backend: () => ({ id: "fixture", identity: "fixture", local: true, run: async () => ({
   model: "local/model", response: { answers: { correction: { type: "yesno", probabilities: { true: 0.95, false: 0.05 } } } },
  }) }),
 });
 const h = fixture(createDecisionAdvisor(decisions, { workspaceHash: "repo-a", localOnly: () => true }), async owner => {
  const signal = owner!.signal;
  reportDraft(signal);
  await new Promise<void>((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
 });
 h.runtime.configure({ enabled: true, autoLessons: true, byteBudget: 8192, topK: 20 });
 const pending = h.runtime.observe(h.sources[1]!);
 try {
  const signal = await Promise.race([started, pending.then(() => { throw new Error("The lesson completed before drafting"); })]);
  await h.runtime.close();
  await pending;
  expect(signal.aborted).toBe(true);
  expect(h.store.list().entries).toEqual([]);
  expect(rejected).toEqual(["cancelled"]);
 } finally { decisions.close(); }
});

it.each(["previous reply", "restored reply", "locality", "point mode"] as const)("refuses to apply advice after a change to %s during the correction draft", async change => {
 let local = false, enabled = true, dispatches = 0;
 const rejected: string[] = [];
 const decisions = new DecisionService({
  settings: () => ({ mode: enabled ? "on" : "off", revision: enabled ? 1 : 2 }), redact: value => value, record: () => {},
  reject: (_id, reason) => { rejected.push(reason); },
  backend: () => ({ id: "fixture", identity: "fixture", local: false, run: async () => ({
   model: "fixture/model", response: { answers: { correction: { type: "yesno", probabilities: { true: 0.95, false: 0.05 } } } },
  }) }),
 });
 const h = fixture(createDecisionAdvisor(decisions, { workspaceHash: "repo-a", localOnly: () => local }), async owner => {
  await Promise.resolve();
  if (change === "locality") local = true;
  if (change === "previous reply") h.sources[0]!.reply = "The previous reply changed.";
  if (change === "restored reply") h.sources[1]!.state = "completed";
  owner!.beforeDispatch();
  dispatches++;
  if (change === "point mode") enabled = false;
 });
 if (change === "restored reply") h.sources.splice(1, 0, { ...h.sources[0]!, turnId: TurnId.parse("trn_00000000000000000000000003"), state: "reverted", reply: "This reply was hidden by rewind." });
 h.runtime.configure({ enabled: true, autoLessons: true, byteBudget: 8192, topK: 20 });
 try {
  await h.runtime.observe(h.sources.at(-1)!);
  expect(dispatches).toBe(change === "point mode" ? 1 : 0);
  expect(h.store.list().entries).toEqual([]);
  expect(rejected).toEqual([change === "locality" ? "local_only" : "cancelled"]);
 } finally { decisions.close(); }
});
