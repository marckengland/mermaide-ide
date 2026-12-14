import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createJobStore, createSessionStore, createTurnStore, migrate, openDatabase } from "@mermaide/storage";
import { SessionId, TurnId } from "@mermaide/protocol";
import { expect, it } from "vitest";
import { Engine } from "../src/index.ts";
import { ScriptedModel, stop, text } from "./support/scripted.ts";
it.each(["before-commit","before-dispatch","before-return","after-return"])("recovers a real SIGKILL at %s with one child and one parent continuation",async boundary=>{
  const dir=mkdtempSync(join(tmpdir(),"jobs-crash-")),file=join(dir,"core.db");
  const worker=spawn(process.execPath,[fileURLToPath(new URL("./fault/jobs-worker.ts",import.meta.url)),boundary,file],{stdio:["ignore","pipe","pipe"]});
  const exit=new Promise<void>(resolve=>worker.once("exit",()=>resolve()));let stderr="",stdout="";
  worker.stderr.on("data",chunk=>{stderr+=String(chunk);});
  let engine:Engine|undefined,db:ReturnType<typeof openDatabase>|undefined;
  try {
    const ready=await new Promise<{sessionId:string;turnId:string}>((resolve,reject)=>{
      const timer=setTimeout(()=>reject(Error("Crash fixture failed: "+stderr)),15000);
      worker.stdout.on("data",chunk=>{stdout+=String(chunk);if(stdout.includes("\n")){clearTimeout(timer);resolve(JSON.parse(stdout.split("\n")[0]!));}});
      worker.once("exit",code=>{clearTimeout(timer);reject(Error("Worker exited "+String(code)+": "+stderr));});
    });
    worker.kill("SIGKILL");await exit;
    db=openDatabase(file);migrate(db);
    const jobs=createJobStore(db),sessions=createSessionStore(db),turns=createTurnStore(db),sessionId=SessionId.parse(ready.sessionId),turnId=TurnId.parse(ready.turnId);
    // Expired leases model the recovery grace period without sleeping in the test.
    const clock=()=>Date.now()+60000;
    const model=new ScriptedModel(boundary==="before-commit"||boundary==="before-dispatch"?[[text("child done"),stop],[text("parent done"),stop]]:[[text("parent done"),stop]]);
    engine=new Engine({jobs,sessions,turns,model,subagents:true,clock});
    engine.turns.recover();await engine.turns.whenIdle();
    expect(turns.getTurn(turnId)?.state).toBe("completed");
    const children=engine.listSessions().filter(item=>item.parent!==null);expect(children).toHaveLength(1);
    expect(turns.listTurns(children[0]!.id)).toHaveLength(1);
    expect(turns.turnMessages(turnId).flatMap(message=>message.content).filter(part=>part.type==="tool-result")).toHaveLength(1);
    const call=turns.toolCallsForTurn(turnId)[0]!;
    expect(jobs.delegation(call.id)?.state).toBe("returned");
    expect(turns.history(sessionId).filter(message=>message.role==="assistant"&&message.content.some(part=>part.type==="text"&&part.text==="parent done"))).toHaveLength(1);
  } finally {worker.kill("SIGKILL");await exit;await engine?.close();db?.close();rmSync(dir,{recursive:true,force:true});}
},30000);
