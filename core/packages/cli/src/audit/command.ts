import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { AuditPage } from "@mermaide/protocol";
import { connectCore } from "../connect.ts";
export interface AuditArgs {workspace?:string;dataDir?:string;json:boolean;verify:boolean;limit?:number;before?:number}
/** A diagnostics-only Core can inspect a stopped workspace without recovering its jobs. */
export async function runAudit(args:AuditArgs,defaults:{workspace:string;dataDir:string;entry:string}):Promise<number>{
 let core:Awaited<ReturnType<typeof connectCore>>|undefined;
 const controller=new AbortController(),cancel=()=>controller.abort();process.once("SIGINT",cancel);process.once("SIGTERM",cancel);
 try{
  core=await connectCore({workspace:realpathSync(resolve(args.workspace??defaults.workspace)),dataDir:resolve(args.dataDir??defaults.dataDir),startIfMissing:true,signal:controller.signal,launch:{executable:process.execPath,args:[defaults.entry],serveArgs:["--diagnostics-only"]}});
  const reply=await core.client.call("getAudit",{query:{verify:args.verify?"true":"false",...(args.limit?{limit:args.limit}:{}),...(args.before?{before:args.before}:{})}});if(!reply.ok)throw Error("unavailable");
  const page=AuditPage.parse(reply.value);process.stdout.write(args.json?JSON.stringify(page)+"\n":[`Action audit: ${page.integrity.state} (${page.integrity.verification} check)`,...page.entries.map(e=>`${e.seq} ${e.at} ${e.kind} ${e.phase} ${e.action??""} ${e.status??""}`),page.next?`Older entries: --before ${page.next}`:"No older workspace entries."].join("\n")+"\n");
  return page.integrity.complete?0:1;
 }catch{process.stderr.write("Action audit inspection is unavailable. Open Doctor and retain the existing evidence.\n");return controller.signal.aborted?130:2;}
 finally{process.off("SIGINT",cancel);process.off("SIGTERM",cancel);await core?.close();}
}
