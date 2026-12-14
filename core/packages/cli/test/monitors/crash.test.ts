import {spawn} from "node:child_process";
import {mkdtempSync,readFileSync,rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {fileURLToPath} from "node:url";
import {expect,it} from "vitest";
import {createJobStore,createMonitorStore,migrate,openDatabase} from "@mermaide/storage";
import {MonitorService} from "../../src/monitors/service.ts";
it.each(["check","action"])("does not replay an uncertain %s effect after a real SIGKILL",async boundary=>{
 const root=mkdtempSync(join(tmpdir(),"monitor-crash-")),file=join(root,"core.db"),marker=join(root,"effect.txt");
 const worker=spawn(process.execPath,[fileURLToPath(new URL("./support/crash-worker.ts",import.meta.url)),file,marker,boundary],{stdio:["ignore","pipe","pipe"]});
 const exited=new Promise<void>(resolve=>worker.once("exit",()=>resolve()));let stdout="",stderr="",db:ReturnType<typeof openDatabase>|undefined,service:MonitorService|undefined;
 worker.stderr.on("data",chunk=>{stderr+=String(chunk);});
 try{
  const ready=await new Promise<{id:string}>((resolve,reject)=>{const timer=setTimeout(()=>reject(Error("Monitor crash worker not ready: "+stderr)),15000);worker.stdout.on("data",chunk=>{stdout+=String(chunk);if(stdout.includes("\n")){clearTimeout(timer);resolve(JSON.parse(stdout.split("\n")[0]!));}});worker.once("exit",()=>{clearTimeout(timer);reject(Error("Monitor crash worker exited: "+stderr));});});
  worker.kill("SIGKILL");await exited;db=openDatabase(file);migrate(db);const jobs=createJobStore(db),store=createMonitorStore(db);let executions=0;const events:unknown[]=[];
  service=new MonitorService({store,jobs,clock:()=>Date.now()+60000,ports:{check:async()=>{executions++;return {exitCode:1};},command:async()=>{executions++;},startAgent:()=>{throw Error("No model permitted");},agentState:()=>"missing",abortAgent:()=>{},notify:event=>{events.push(event);}}});await service.tick();
  expect(executions).toBe(0);expect(readFileSync(marker,"utf8")).toBe("effect\n");expect(store.get(ready.id)).toMatchObject({enabled:false,outcome:"uncertain",activeJob:null});expect(events).toHaveLength(1);await service.tick();expect(events).toHaveLength(1);
 }finally{worker.kill("SIGKILL");await exited;await service?.close();db?.close();rmSync(root,{recursive:true,force:true});}
},30000);
