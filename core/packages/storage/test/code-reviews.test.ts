import { expect,it } from "vitest";
import { migrate,openDatabase } from "../src/index.ts";
import { createCodeReviewStore } from "../src/code-reviews.ts";
import { SessionId } from "@mermaide/protocol";
it("persists opt-in review settings with stale-revision refusal and interrupts unfinished work without replay",()=>{
 const db=openDatabase(":memory:");migrate(db);const store=createCodeReviewStore(db);
 try{expect(store.settings()).toEqual({revision:0,onStop:false,specTask:false,mode:"code"});expect(store.configure({expectedRevision:0,onStop:true,specTask:false,mode:"security"}).revision).toBe(1);expect(()=>store.configure({expectedRevision:0,onStop:false,specTask:false,mode:"code"})).toThrow(/changed|stale/i);expect(createCodeReviewStore(db).settings()).toMatchObject({revision:1,onStop:true});expect(store.recover()).toBe(0);expect(store.list(SessionId.parse("ses_00000000000000000000000001"))).toEqual({runs:[],truncated:false});}finally{db.close();}
});

import { harness } from "../../engine/test/support/scripted.ts";
import type { CodeReviewRun } from "@mermaide/protocol";
it("binds immutable source/owner, deduplicates operations and recovers an interrupted run without discarding its captured source",async()=>{
 const h=harness({}),store=createCodeReviewStore(h.db),at="2026-11-05T00:00:00.000Z",id="rev_"+"a".repeat(32);
 const run:CodeReviewRun={id,revision:0,sessionId:h.sessionId,target:{kind:"session",sessionId:h.sessionId},mode:"code",sourceHash:"b".repeat(64),configurationHash:"c".repeat(64),authors:["p/author"],unknownAuthors:false,reviewers:["p/reviewer"],state:"queued",verdict:"pending",files:[{path:"src/a.ts",status:"added",beforeHash:null,afterHash:"d".repeat(64),beforeLines:0,afterLines:1}],skipped:[],groups:[],findings:[],graph:"unavailable",summary:"Queued",problem:null,createdAt:at,updatedAt:at};
 try{store.put(run,{"src/a.ts":{before:null,after:"added\n"}},{key:"op",requestHash:"e".repeat(64)});expect(store.operation("op","e".repeat(64))?.id).toBe(id);expect(()=>store.operation("op","f".repeat(64))).toThrow(/different|conflict/i);expect(store.recover()).toBe(1);expect(store.recover()).toBe(0);expect(store.get(id)).toMatchObject({state:"interrupted",verdict:"incomplete",revision:1});expect(store.source(id,"src/a.ts","after")).toBe("added\n");expect(store.source(id,"../outside","after")).toBeUndefined();expect(()=>store.put({...run,revision:2,state:"completed",sourceHash:"f".repeat(64)})).toThrow(/source|identity/i);expect(store.list(h.sessionId).runs).toHaveLength(1);}
 finally{await h.engine.close();h.db.close();}
});
