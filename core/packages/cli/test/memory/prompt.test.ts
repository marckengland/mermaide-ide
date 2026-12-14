import {SessionId,TurnId} from "@mermaide/protocol";
import {ProviderModelClient} from "../../../providers/src/client.ts";
import type {LanguageModelV4} from "@ai-sdk/provider";
import {mkdtempSync,realpathSync,rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {afterEach,expect,it} from "vitest";
import {PromptBuilder} from "@mermaide/engine";
import {MemoryStore} from "../../src/memory/store.ts";
import {memoryContributor} from "../../src/memory/prompt.ts";
import {harness,ScriptedModel,text,stop} from "../../../engine/test/support/scripted.ts";
const cleanups:(()=>void|Promise<void>)[]=[];afterEach(async()=>{for(const close of cleanups.splice(0))await close();});
function fixture(){const root=realpathSync(mkdtempSync(join(tmpdir(),"memory-prompt-"))),store=new MemoryStore({configDir:join(root,"config"),dataDir:join(root,"data"),repo:"repo-a",hasSecrets:()=>false});cleanups.push(()=>{store.close();rmSync(root,{recursive:true,force:true});});let entry=store.propose({scope:"repo",kind:"preference",content:"Always use the fixture TypeScript convention.",evidence:["Explicit fixture preference."],strength:1});entry=store.review(entry.id,{revision:entry.revision,digest:entry.digest,decision:"approve",allowGlobal:false});store.configure({enabled:true,byteBudget:256,topK:20});return {store,entry,prompt:new PromptBuilder({contributors:[memoryContributor(store)]})};}
it("injects reviewed bounded memory, reports its byte budget, and performs no model call for previews",async()=>{
 const f=fixture(),model=new ScriptedModel([[text("Done."),stop]]),h=harness({model,prompt:f.prompt});cleanups.unshift(async()=>{await h.engine.close();h.db.close();});
 const before=h.engine.turns.promptContext(h.sessionId);expect(before).toMatchObject({ok:true,value:{memory:{enabled:true,limitBytes:256,entries:1}}});expect(model.requests).toHaveLength(0);
 const turn=h.engine.turns.submit(h.sessionId,{prompt:"Implement the TypeScript feature."});expect(turn.ok).toBe(true);await h.engine.turns.whenIdle();expect(model.requests).toHaveLength(1);expect(model.requests[0]!.system+(model.requests[0]!.systemTurn??"")).toContain("fixture TypeScript convention");const context=h.engine.turns.promptContext(h.sessionId);if(!context.ok)throw Error();expect(context.value.memory!.usedBytes).toBeLessThanOrEqual(256);
});
it("refuses a stale memory snapshot changed during awaited routing preflight before a provider request",async()=>{
 const f=fixture(),model=new ScriptedModel([[text("Must not be called."),stop]]),h=harness({model,prompt:f.prompt,routing:{select:async()=>"fixture/model",decisions:()=>[],review:()=>{},preflight:async()=>{f.store.remove(f.entry.id,{revision:f.entry.revision,digest:f.entry.digest});}}});cleanups.unshift(async()=>{await h.engine.close();h.db.close();});const turn=h.engine.turns.submit(h.sessionId,{prompt:"Use TypeScript."});if(!turn.ok)throw Error();await h.engine.turns.whenIdle();expect(model.requests).toHaveLength(0);expect(h.engine.turns.get(turn.value.id)).toMatchObject({ok:true,value:{state:"failed"}});
});
it("revalidates after awaited provider admission, releasing its lease without dispatching withdrawn memory",async()=>{
 const f=fixture();let network=0,closed=0,dispatched=0;
 const model=new ProviderModelClient({model:()=>({doStream:async()=>{network++;throw Error("Must not dispatch.");}}) as unknown as LanguageModelV4,prepare:async()=>{await Promise.resolve();f.store.remove(f.entry.id,{revision:f.entry.revision,digest:f.entry.digest});return {dispatched:()=>{dispatched++;},finish:()=>{},close:()=>{closed++;}};}});
 const h=harness({model,prompt:f.prompt});cleanups.unshift(async()=>{await h.engine.close();h.db.close();});const turn=h.engine.turns.submit(h.sessionId,{prompt:"Use TypeScript."});if(!turn.ok)throw Error();await h.engine.turns.whenIdle();expect(network).toBe(0);expect(dispatched).toBe(0);expect(closed).toBe(1);expect(h.engine.turns.get(turn.value.id)).toMatchObject({ok:true,value:{state:"failed"}});
});
it("counts a confirmed lesson once per turn, never previews or a failed unconfirmed request",async()=>{
 const f=fixture();f.store.remove(f.entry.id,{revision:f.entry.revision,digest:f.entry.digest});f.store.configure({enabled:true,byteBudget:8192,topK:20});let lesson=f.store.propose({scope:'repo',kind:'lesson',content:'Inspect the TypeScript error before retrying.',evidence:['Explicit user correction.'],strength:1,lesson:{trigger:'correction',applicability:'TypeScript failure',action:'Read the error',verificationMethod:'User correction',supersedes:[],source:{sessionId:SessionId.parse('ses_00000000000000000000000001'),turnId:TurnId.parse('trn_00000000000000000000000001'),digest:'a'.repeat(64),outcomeRevision:0,failureTurnId:null}}});lesson=f.store.review(lesson.id,{revision:lesson.revision,digest:lesson.digest,decision:'approve',allowGlobal:false});const model=new ScriptedModel([[text('Done.'),stop],async function*(){throw Error('Unconfirmed provider failure');}]),h=harness({model,prompt:f.prompt});cleanups.unshift(async()=>{await h.engine.close();h.db.close();});h.engine.turns.promptContext(h.sessionId);h.engine.turns.promptContext(h.sessionId);expect(f.store.get(lesson.id)?.applications).toBe(0);h.engine.turns.submit(h.sessionId,{prompt:'Use TypeScript.'});await h.engine.turns.whenIdle();expect(f.store.get(lesson.id)?.applications).toBe(1);h.engine.turns.promptContext(h.sessionId);h.engine.turns.submit(h.sessionId,{prompt:'Use TypeScript again.'});await h.engine.turns.whenIdle();expect(f.store.get(lesson.id)?.applications).toBe(1);expect(model.requests).toHaveLength(2);
});
