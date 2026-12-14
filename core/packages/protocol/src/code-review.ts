import { z } from "zod";
import { ModelRef, SessionId, TurnId } from "./schemas.ts";
const hash=z.string().regex(/^[a-f0-9]{64}$/),path=z.string().min(1).max(2000).refine(value=>!value.startsWith("/")&&!/[\\\x00-\x1f\x7f:]/.test(value)&&value.split("/").every(part=>part!==""&&part!=="."&&part!==".."&&part.toLowerCase()!==".git"),"Use a canonical workspace-relative path");
const ref=z.string().min(1).max(300).refine(value=>!value.startsWith("-")&&!/[\x00-\x20\x7f]/.test(value),"Use a local Git ref or commit ID");
export const CodeReviewId=z.string().regex(/^rev_[a-f0-9]{32}$/);
export const CodeReviewTarget=z.discriminatedUnion("kind",[
 z.object({kind:z.literal("session"),sessionId:SessionId,turnId:TurnId.optional()}).strict(),
 z.object({kind:z.literal("staged"),authorModels:z.array(ModelRef).max(20).default([])}).strict(),
 z.object({kind:z.literal("git"),base:ref,head:ref,authorModels:z.array(ModelRef).max(20).default([])}).strict(),
 z.object({kind:z.literal("pr"),number:z.number().int().positive().max(10000000),base:ref,authorModels:z.array(ModelRef).max(20).default([])}).strict(),
]);
export type CodeReviewTarget=z.infer<typeof CodeReviewTarget>;
export const StartCodeReview=z.object({target:CodeReviewTarget,mode:z.enum(["code","security"]).default("code"),instructions:z.string().max(8000).default(""),operationKey:z.string().min(1).max(200).optional(),timeoutSeconds:z.number().int().min(1).max(7200).optional()}).strict();
export type StartCodeReview=z.infer<typeof StartCodeReview>;
export const CodeReviewCandidate=z.object({path,line:z.number().int().positive(),side:z.enum(["before","after"]).default("after"),severity:z.enum(["P0","P1","P2","P3"]),category:z.enum(["correctness","regression","security","maintainability"]),message:z.string().trim().min(1).max(4000),suggestion:z.string().max(4000).optional()}).strict();
export type CodeReviewCandidate=z.infer<typeof CodeReviewCandidate>;
export const CodeReviewResponse=z.object({summary:z.string().max(4000),findings:z.array(CodeReviewCandidate).max(50)}).strict();
export const CodeReviewTrace=z.object({path,side:z.enum(["before","after"]).default("after"),line:z.number().int().positive(),quote:z.string().trim().min(1).max(1000),explanation:z.string().trim().min(1).max(2000)}).strict();
export const CodeReviewVerification=z.object({reproduced:z.boolean(),summary:z.string().max(4000),trace:z.array(CodeReviewTrace).max(20)}).strict();
export type CodeReviewVerification=z.infer<typeof CodeReviewVerification>;
export const CodeReviewFinding=CodeReviewCandidate.extend({id:hash,groupId:hash,reviewers:z.array(ModelRef).min(1).max(20),status:z.enum(["confirmed","unconfirmed"]),verifier:ModelRef.nullable(),verification:CodeReviewVerification.nullable(),evidenceHashes:z.array(z.object({path,side:z.enum(["before","after"]),hash}).strict()).max(20)}).strict();
export type CodeReviewFinding=z.infer<typeof CodeReviewFinding>;
export const CodeReviewWorker=z.object({sessionId:SessionId,turnId:TurnId,model:ModelRef,agent:z.enum(["review","security-verifier"])}).strict();
export type CodeReviewWorker=z.infer<typeof CodeReviewWorker>;
export const CodeReviewGroup=z.object({id:hash,paths:z.array(path).max(200),changedLines:z.number().int().nonnegative(),state:z.enum(["pending","running","completed","failed"]),workers:z.array(CodeReviewWorker).max(100),problem:z.string().max(2000).nullable()}).strict();
export const CodeReviewSourceFile=z.object({path,status:z.enum(["added","deleted","modified"]),beforeHash:hash.nullable(),afterHash:hash.nullable(),beforeLines:z.number().int().nonnegative(),afterLines:z.number().int().nonnegative()}).strict();
export type CodeReviewSourceFile=z.infer<typeof CodeReviewSourceFile>;
const CodeReviewTriage=z.object({
 order:z.array(hash).min(1).max(10),
 duplicates:z.array(z.object({findingId:hash,duplicateOf:hash}).strict()).max(9),
}).strict();
export type CodeReviewTriage=z.infer<typeof CodeReviewTriage>;
export const CodeReviewRun=z.object({
 id:CodeReviewId,revision:z.number().int().nonnegative(),sessionId:SessionId,target:CodeReviewTarget,mode:z.enum(["code","security"]),sourceHash:hash,configurationHash:hash,
 authors:z.array(ModelRef).max(20),unknownAuthors:z.boolean().default(false),reviewers:z.array(ModelRef).max(2),state:z.enum(["queued","running","completed","failed","stopped","interrupted","stale"]),verdict:z.enum(["pending","passed","findings","incomplete"]),
 files:z.array(CodeReviewSourceFile).max(200),skipped:z.array(z.string().max(2000)).max(200),groups:z.array(CodeReviewGroup).max(64),findings:z.array(CodeReviewFinding).max(500),
 graph:z.enum(["unavailable","available"]),summary:z.string().max(8000),problem:z.string().max(2000).nullable(),createdAt:z.iso.datetime(),updatedAt:z.iso.datetime(),
}).strict();
export type CodeReviewRun=z.infer<typeof CodeReviewRun>;
export const CodeReviewPage=z.object({runs:z.array(CodeReviewRun.extend({triage:CodeReviewTriage.optional()})).max(10),truncated:z.boolean(),currentness:z.literal("unchecked").default("unchecked"),triaging:z.array(CodeReviewId).max(4).optional()}).strict();
export const CodeReviewSettings=z.object({revision:z.number().int().nonnegative(),onStop:z.boolean(),specTask:z.boolean(),mode:z.enum(["code","security"])}).strict();
export type CodeReviewSettings=z.infer<typeof CodeReviewSettings>;
export const PutCodeReviewSettings=CodeReviewSettings.omit({revision:true}).extend({expectedRevision:z.number().int().nonnegative()}).strict();
export type PutCodeReviewSettings=z.infer<typeof PutCodeReviewSettings>;
export const CodeReviewParams=z.object({id:CodeReviewId}).strict();
export const CodeReviewStop=z.object({expectedRevision:z.number().int().nonnegative()}).strict();
export const CodeReviewQuery=z.object({session:SessionId.optional()}).strict();
export const CodeReviewSourceQuery=z.object({path,side:z.enum(["before","after"])}).strict();
export const CodeReviewSourceContent=z.object({path,side:z.enum(["before","after"]),content:z.string().max(1048576),sourceHash:hash}).strict();

export type CodeReviewPage=z.infer<typeof CodeReviewPage>;
export type CodeReviewSourceContent=z.infer<typeof CodeReviewSourceContent>;

export const CodeReviewCancelOperation=z.object({operationKey:z.string().min(1).max(200)}).strict();
export const CodeReviewCancelled=z.object({id:CodeReviewId,cancelled:z.literal(true)}).strict();
export type CodeReviewCancelled=z.infer<typeof CodeReviewCancelled>;
