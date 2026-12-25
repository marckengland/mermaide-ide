import { mkdirSync,mkdtempSync,realpathSync,rmSync,writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Snapshot } from "@mermaide/snapshot";
import { expect,it } from "vitest";
import { harness,ScriptedModel,call,toolCalls,text,stop } from "../../engine/test/support/scripted.ts";
import { writeFileTool } from "../../engine/test/support/write-tool.ts";
import { captureSessionReview } from "../src/code-review/source-session.ts";
it("reviews the original checkpoint even after manual hunk acceptance and binds later source changes",async()=>{
 const dir=realpathSync.native(mkdtempSync(join(tmpdir(),"review-session-"))),workspace=join(dir,"ws");mkdirSync(workspace);writeFileSync(join(workspace,"a.ts"),"before\n");const snapshot=new Snapshot({worktree:workspace,gitdir:join(dir,"snapshot")});
 const h=harness({model:new ScriptedModel([[call("write-one","write",{path:"a.ts",content:"after\n"}),toolCalls],[text("done"),stop]]),tools:[writeFileTool(workspace)],checkpoints:{snapshot}});
 try{expect(h.engine.updateSession(h.sessionId,{model:"p/author",mode:"autopilot"}).ok).toBe(true);const submitted=h.engine.turns.submit(h.sessionId,{prompt:"Edit the fixture."});if(!submitted.ok)throw Error(submitted.error.message);await h.engine.turns.whenIdle();expect((await h.engine.changes!.acceptAll(h.sessionId,submitted.value.id)).ok).toBe(true);
 const options={workspace,engine:h.engine,turns:h.store,snapshot,target:{kind:"session" as const,sessionId:h.sessionId},allowed:()=>true,redact:(value:string)=>value,signal:new AbortController().signal};const captured=await captureSessionReview(options);expect(captured.frames["a.ts"]).toEqual({before:"before\n",after:"after\n"});expect(captured.authors).toContain("p/author");writeFileSync(join(workspace,"a.ts"),"later\n");expect((await captureSessionReview(options)).sourceHash).not.toBe(captured.sourceHash);
 const excluded=await captureSessionReview({...options,allowed:path=>!path.endsWith("a.ts")});expect(excluded.files).toEqual([]);expect(excluded.skipped).toContain("a.ts");
 }finally{await h.engine.close();h.db.close();rmSync(dir,{recursive:true,force:true});}
});
it("retains unknown authorship when external and native edits share a session",async()=>{
 const dir=realpathSync.native(mkdtempSync(join(tmpdir(),"review-authorship-"))),workspace=join(dir,"ws");mkdirSync(workspace);const snapshot=new Snapshot({worktree:workspace,gitdir:join(dir,"snapshot")}),model=new ScriptedModel([[call("native-write","write",{path:"a.ts",content:"native\n"}),toolCalls],[text("done"),stop],[call("external-write","write",{path:"b.ts",content:"external\n"}),toolCalls],[text("done"),stop]]),h=harness({model,tools:[writeFileTool(workspace)],checkpoints:{snapshot}});
 try{for(const model of ["p/native","external/fixture"]){expect(h.engine.updateSession(h.sessionId,{model,mode:"autopilot"}).ok).toBe(true);expect(h.engine.turns.submit(h.sessionId,{prompt:"Edit the next fixture."}).ok).toBe(true);await h.engine.turns.whenIdle();}
 const captured=await captureSessionReview({workspace,engine:h.engine,turns:h.store,snapshot,target:{kind:"session",sessionId:h.sessionId},allowed:()=>true,redact:text=>text,signal:new AbortController().signal});expect(captured).toMatchObject({authors:["p/native"],unknownAuthors:true});expect(captured.files.map(file=>file.path)).toEqual(["a.ts","b.ts"]);
 }finally{await h.engine.close();h.db.close();rmSync(dir,{recursive:true,force:true});}
});
