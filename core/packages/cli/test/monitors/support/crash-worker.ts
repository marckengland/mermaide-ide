import {appendFileSync,writeSync} from "node:fs";
import {MonitorDefinition} from "@mermaide/protocol";
import {createJobStore,createMonitorStore,migrate,openDatabase} from "@mermaide/storage";
import {MonitorService} from "../../../src/monitors/service.ts";
const [file,marker,boundary]=process.argv.slice(2);if(!file||!marker)throw Error();
const effectFile=marker;
const db=openDatabase(file);migrate(db);const jobs=createJobStore(db),store=createMonitorStore(db);
const item=store.create(MonitorDefinition.parse({name:"Crash fixture",schedule:{everySeconds:60},check:{kind:"command",command:"fixture check"},condition:{kind:"exit",code:1},onTrigger:boundary==="action"?{kind:"run-command",command:"fixture action"}:{kind:"notify"}}),"ses_00000000000000000000000000",Date.now()-60001);
function crashPoint(){appendFileSync(effectFile,"effect\n");writeSync(1,JSON.stringify({id:item.id})+"\n");Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0);}
const service=new MonitorService({jobs,store,ports:{check:async()=>{if(boundary==="check")crashPoint();return {exitCode:1};},command:async()=>{crashPoint();},startAgent:()=>{throw Error("No model permitted");},agentState:()=>"missing",abortAgent:()=>{},notify:()=>{}}});
await service.tick();
