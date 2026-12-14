import { z } from 'zod';
import { SessionId, SpecIdSchema, SpecRoot } from './schemas.ts';
export const GitWorkflowSpec=z.object({id:SpecIdSchema,root:SpecRoot}).strict();
export const GitWorkflowSettings=z.object({branchPerSpec:z.boolean(),commitPerTask:z.boolean(),baseBranch:z.string().regex(/^[A-Za-z0-9][A-Za-z0-9/._-]{0,199}$/).refine(s=>!s.includes('..'))}).strict().refine(s=>!s.branchPerSpec||s.commitPerTask,'Branch-per-spec requires commit-per-task.');
const base={spec:GitWorkflowSpec,sessionId:SessionId};
export const PlanGitWorkflow=z.discriminatedUnion('action',[
 z.object({...base,action:z.literal('configure'),settings:GitWorkflowSettings}).strict(),
 z.object({...base,action:z.literal('push')}).strict(),
 z.object({...base,action:z.literal('pr'),client:z.enum(['gh','glab'])}).strict(),
 z.object({...base,action:z.literal('install-hooks')}).strict(),
 z.object({...base,action:z.literal('remove-hooks')}).strict(),
]).meta({id:'PlanGitWorkflow'});
export type PlanGitWorkflow=z.infer<typeof PlanGitWorkflow>;
export const GitWorkflowPlan=z.object({id:z.string().uuid(),approvalHash:z.string().regex(/^[a-f0-9]{64}$/),action:z.enum(['configure','push','pr','install-hooks','remove-hooks']),description:z.string().max(131072),expiresAt:z.iso.datetime()}).strict().meta({id:'GitWorkflowPlan'});
export type GitWorkflowPlan=z.infer<typeof GitWorkflowPlan>;
export const ApplyGitWorkflow=z.object({id:z.string().uuid(),approvalHash:GitWorkflowPlan.shape.approvalHash,reviewed:z.literal(true)}).strict().meta({id:'ApplyGitWorkflow'});
export type ApplyGitWorkflow=z.infer<typeof ApplyGitWorkflow>;
export const GitWorkflowResult=z.object({message:z.string().max(8192)}).strict().meta({id:'GitWorkflowResult'});
export type GitWorkflowResult=z.infer<typeof GitWorkflowResult>;
export const RunGitHook=z.object({trigger:z.enum(['PreCommit','PostCommit']),sessionId:SessionId.optional(),chain:z.array(z.string().max(512)).max(16).default([])}).strict().meta({id:'RunGitHook'});
export type RunGitHook=z.infer<typeof RunGitHook>;
export const GitHookResult=z.object({allowed:z.boolean(),message:z.string().max(8192)}).strict().meta({id:'GitHookResult'});
export type GitHookResult=z.infer<typeof GitHookResult>;
