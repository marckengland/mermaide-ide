import { z } from "zod";
import { SessionId } from "./schemas.ts";
const command = z.string().trim().min(1).max(8000).refine(value => !value.includes("\0"), "NUL is not allowed");
const repository = z.string().regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/).max(200);
const url = z.string().url().max(2000).refine(value => { const u=new URL(value);return ["https:","http:"].includes(u.protocol)&&!u.username&&!u.password; }, "Use an HTTP URL without credentials");
const file = z.string().min(1).max(1000).refine(value => !value.includes("\0")&&!value.includes("\\")&&!value.startsWith("/")&&!value.split("/").some(part=>part==="..")&&!/^[A-Za-z]:/.test(value), "Use a workspace-relative path");
export const MonitorId=z.string().regex(/^mon_[a-f0-9]{32}$/);
export const MonitorParams=z.object({id:MonitorId});
export const MonitorCheck=z.discriminatedUnion("kind",[
  z.object({kind:z.literal("command"),command}).strict(),
  z.object({kind:z.literal("http"),url}).strict(),
  z.object({kind:z.literal("file"),path:file}).strict(),
  z.object({kind:z.literal("pr"),repository,number:z.number().int().positive().max(Number.MAX_SAFE_INTEGER),credential:z.string().regex(/^\$env:[A-Za-z_][A-Za-z0-9_]*$/).optional()}).strict(),
  z.object({kind:z.literal("ci"),repository,runId:z.number().int().positive().max(Number.MAX_SAFE_INTEGER),credential:z.string().regex(/^\$env:[A-Za-z_][A-Za-z0-9_]*$/).optional()}).strict(),
]);
export type MonitorCheck=z.infer<typeof MonitorCheck>;
export const MonitorCondition=z.discriminatedUnion("kind",[
  z.object({kind:z.literal("exit"),code:z.number().int().min(0).max(255)}).strict(),
  z.object({kind:z.literal("status"),code:z.number().int().min(100).max(599)}).strict(),
  z.object({kind:z.literal("contains"),text:z.string().min(1).max(1000)}).strict(),
  z.object({kind:z.literal("exists"),value:z.boolean()}).strict(),
  z.object({kind:z.literal("state"),value:z.enum(["open","closed","merged","queued","in_progress","success","failure","cancelled","skipped","timed_out","action_required","neutral","stale","pending","waiting","requested","completed"])}).strict(),
  z.object({kind:z.literal("changed")}).strict(),
]);
export type MonitorCondition=z.infer<typeof MonitorCondition>;
export const MonitorAction=z.discriminatedUnion("kind",[
  z.object({kind:z.literal("notify")}).strict(),
  z.object({kind:z.literal("run-command"),command}).strict(),
  z.object({kind:z.literal("run-agent"),agent:z.string().min(1).max(100),prompt:z.string().trim().min(1).max(16000),model:z.string().min(1).max(200).optional()}).strict(),
]);
export const MonitorDefinition=z.object({name:z.string().trim().min(1).max(100),schedule:z.object({everySeconds:z.number().int().min(60).max(2_592_000)}).strict(),check:MonitorCheck,condition:MonitorCondition,onTrigger:MonitorAction}).strict().superRefine((value,ctx)=>{
  const allowed:Record<string,readonly string[]>={command:["exit","contains","changed"],http:["status","contains","changed"],file:["exists","contains","changed"],pr:["state","changed"],ci:["state","changed"]};
  if(!allowed[value.check.kind]!.includes(value.condition.kind))ctx.addIssue({code:"custom",path:["condition"],message:"This condition cannot evaluate this check"});
});
export type MonitorDefinition=z.infer<typeof MonitorDefinition>;
export const MonitorOutcome=z.enum(["idle","clear","triggered","failed","uncertain","cancelled"]);
export const MonitorRecord=z.object({id:MonitorId,definition:MonitorDefinition,sessionId:SessionId,revision:z.number().int().positive(),enabled:z.boolean(),nextDue:z.number().int().nonnegative(),activeJob:z.string().nullable(),lastChecked:z.number().int().nonnegative().nullable(),lastMatched:z.boolean(),fingerprint:z.string().nullable(),outcome:MonitorOutcome,triggerCount:z.number().int().nonnegative(),runCount:z.number().int().nonnegative(),hasError:z.boolean()}).strict();
export type MonitorRecord=z.infer<typeof MonitorRecord>;
export const MonitorList=z.object({monitors:z.array(MonitorRecord).max(100)}).strict();
export const MonitorControl=z.object({revision:z.number().int().positive(),enabled:z.boolean()}).strict();
export const MonitorEvent=z.object({monitorId:MonitorId,runId:z.string().min(1).max(160),sessionId:SessionId,reason:z.enum(["triggered","failed","uncertain"])}).strict();

export const MonitorRevision=z.object({revision:z.number().int().positive()}).strict();
export const MonitorRemoved=z.object({removed:z.boolean()}).strict();
