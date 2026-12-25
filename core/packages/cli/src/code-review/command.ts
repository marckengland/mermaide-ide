import { assertReviewHookSupported, publishReviewHook } from "./hook-publish.ts";
import { parseReviewArgs } from "./args.ts";
export { parseReviewArgs } from "./args.ts";
import { runOwnedReview, type ReviewClient } from "./client.ts";
import { createHash, randomUUID } from "node:crypto";
import { lstat,mkdir,open,realpath } from "node:fs/promises";
import { join,resolve } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { CodeReviewRun, CodeReviewCancelled, type CoreClient } from "@mermaide/protocol";
import { ReviewGitReader } from "@mermaide/snapshot";
import { connectCore } from "../connect.ts";
const quote=(value:string)=>"'"+value.replaceAll("'","'\\''")+"'";

export function hookProposal(input:{workspace:string;dataDir:string;executable:string;entry:string}) {
 if(Object.values(input).some(value=>/[\x00-\x1f\x7f]/.test(value)))throw new Error("Hook paths cannot contain control characters.");
 const script=`#!/bin/sh\n# Mermaide independent staged review; requires the owning Core and two review models.\nexec ${quote(input.executable)} ${quote(input.entry)} review --staged --workspace ${quote(input.workspace)} --data-dir ${quote(input.dataDir)}\n`;
 return {script,hash:createHash("sha256").update(script).digest("hex")};
}
export async function installReviewHook(workspace:string,proposal:ReturnType<typeof hookProposal>,approval:string) {
 if(approval!==proposal.hash||createHash("sha256").update(proposal.script).digest("hex")!==approval)throw new Error("Approve the exact displayed hook hash before installation.");
 assertReviewHookSupported();
 const root=await realpath(workspace),git=new ReviewGitReader(root,()=>true);await git.admit();
 const configured=await git.run(["config","--local","--get","core.hooksPath"],undefined,{expectedCodes:[1]});if(configured.code===0)throw new Error("A custom hooksPath is configured; install the reviewed entry manually without replacing existing hooks.");
 const directory=join(root,".git","hooks");await mkdir(directory,{recursive:true});if(await realpath(directory)!==directory||!(await lstat(directory)).isDirectory())throw new Error("Hook directory must be contained and unlinked.");
 await publishReviewHook({directory,script:proposal.script});
}
export function reviewPassed(run:CodeReviewRun){return run.state==="completed"&&run.verdict!=="incomplete"&&run.verdict!=="pending"&&!run.findings.some(f=>f.status==="confirmed"&&f.severity!=="P3");}
export async function runReviewCommand(args:ReturnType<typeof parseReviewArgs>,defaults:{workspace:string;dataDir:string;entry:string}) {
 const workspace=await realpath(resolve(args.workspace??defaults.workspace)),dataDir=resolve(args.dataDir??defaults.dataDir);
 if(args.installHook){const proposal=hookProposal({workspace,dataDir,executable:process.execPath,entry:defaults.entry});process.stdout.write(proposal.script+`\nApproval hash: ${proposal.hash}\n`);if(!args.approval){process.stdout.write("Inspect this script, then repeat with --approve <hash> to install. Existing hooks are preserved.\n");return 0;}await installReviewHook(workspace,proposal,args.approval);return 0;}
 const controller=new AbortController(),cancel=()=>controller.abort(),connections:Awaited<ReturnType<typeof connectCore>>[]=[];
 process.on("SIGINT",cancel);process.on("SIGTERM",cancel);const timer=setTimeout(cancel,args.timeout*1000);
 const adapter=(client:CoreClient):ReviewClient=>({start:async body=>{const result=await client.call("startCodeReview",{body});if(!result.ok)throw new Error(result.error.message);return CodeReviewRun.parse(result.value);},get:async id=>{const result=await client.call("getCodeReview",{params:{id}});if(!result.ok)throw new Error(result.error.message);return CodeReviewRun.parse(result.value);},cancel:async(id,operationKey)=>{const result=await client.call("stopCodeReview",{params:{id},body:{operationKey}});if(!result.ok)throw new Error(result.error.message);return CodeReviewCancelled.parse(result.value);}});
 const attach=async(signal:AbortSignal)=>{const connection=await connectCore({workspace,dataDir,startIfMissing:false,signal});connections.push(connection);return adapter(connection.client);};
 try{const run=await runOwnedReview({target:args.target!,mode:args.security?"security":"code",operationKey:"cli-review:"+randomUUID(),timeoutSeconds:args.timeout,signal:controller.signal,foreground:()=>attach(controller.signal),cleanup:attach});process.stdout.write(args.json?JSON.stringify(run)+"\n":`${run.id}: ${run.summary}\n${run.problem??""}\n`);return reviewPassed(run)?0:1;}
 finally{clearTimeout(timer);process.off("SIGINT",cancel);process.off("SIGTERM",cancel);await Promise.allSettled(connections.map(connection=>connection.close()));}
}
