import { constants, openSync, fstatSync, readFileSync, closeSync, realpathSync } from "node:fs";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { MonitorDefinition, MonitorId } from "@mermaide/protocol";
import { connectCore } from "../connect.ts";
export interface MonitorsArgs {action:"list"|"add"|"enable"|"disable"|"remove";file?:string;id?:string;revision?:number;workspace?:string;dataDir?:string;json:boolean}
export function parseMonitors(args:readonly string[]):MonitorsArgs{
 const {values,positionals}=parseArgs({args:[...args],options:{workspace:{type:"string"},"data-dir":{type:"string"},json:{type:"boolean",default:false},revision:{type:"string"}},strict:true,allowPositionals:true});
 const action=positionals[0]??"list";if(!["list","add","enable","disable","remove"].includes(action))throw Error();
 if(positionals.length>(action==="list"?1:2))throw Error();
 const file=action==="add"?positionals[1]:undefined;if(action==="add"&&!file)throw Error();
 const id=action==="enable"||action==="disable"||action==="remove"?MonitorId.parse(positionals[1]):undefined;
 const revision=id?Number(values.revision):undefined;if(id&&(!Number.isSafeInteger(revision)||revision!<1))throw Error();
 if(!id&&values.revision!==undefined)throw Error();
 return {action:action as MonitorsArgs["action"],...(file?{file}:{}),...(id?{id,revision:revision!}:{}),...(values.workspace?{workspace:values.workspace}:{}),...(values["data-dir"]?{dataDir:values["data-dir"]}:{}),json:values.json??false};
}
function readDefinition(file:string){const fd=openSync(resolve(file),constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);try{const stat=fstatSync(fd);if(!stat.isFile()||stat.size>32_768)throw Error();const text=readFileSync(fd,"utf8");if(Buffer.byteLength(text)>32_768)throw Error();return MonitorDefinition.parse(JSON.parse(text));}finally{closeSync(fd);}}
/** Connecting and listing never start a Core or perform a monitor check. */
export async function runMonitors(args:MonitorsArgs,defaults:{workspace:string;dataDir:string}):Promise<number>{
 let core:Awaited<ReturnType<typeof connectCore>>|undefined;
 try{
  const definition=args.action==="add"?readDefinition(args.file!):undefined;
  core=await connectCore({workspace:realpathSync(resolve(args.workspace??defaults.workspace)),dataDir:resolve(args.dataDir??defaults.dataDir),startIfMissing:false});
  const reply=args.action==="list"?await core.client.call("listMonitors",{}):args.action==="add"?await core.client.call("createMonitor",{body:definition!}):args.action==="remove"?await core.client.call("removeMonitor",{params:{id:args.id!},body:{revision:args.revision!}}):await core.client.call("controlMonitor",{params:{id:args.id!},body:{revision:args.revision!,enabled:args.action==="enable"}});
  if(!reply.ok)throw Error();process.stdout.write(JSON.stringify(reply.value,null,args.json?undefined:2)+"\n");return 0;
 }catch{process.stderr.write("Monitor request failed. Check the definition, current revision and workspace Core.\n");return 2;}finally{await core?.close();}
}
