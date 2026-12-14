import {z} from "zod";
export const CrewSettings=z.object({revision:z.number().int().nonnegative(),enabled:z.boolean(),baseURL:z.url().max(2048),credentialRef:z.string().regex(/^crew:[A-Za-z0-9:_-]{1,150}$/).nullable()}).strict().meta({id:"CrewSettings"});
export type CrewSettings=z.infer<typeof CrewSettings>;
export const PutCrewSettings=CrewSettings.extend({disclose:z.literal(true)}).strict();
export type PutCrewSettings=z.infer<typeof PutCrewSettings>;
export const CrewStatus=z.object({enabled:z.boolean(),baseURL:z.url().max(2048),mode:z.enum(["off","links","api"]),reason:z.enum(["disabled","not_checked","incompatible","unreachable","credential","invalid","ready","paused"]),version:z.string().max(40).nullable(),connection:z.uuid(),revision:z.number().int().nonnegative()}).strict().meta({id:"CrewStatus"});
export type CrewStatus=z.infer<typeof CrewStatus>;
export const CrewDispatch=z.object({id:z.uuid(),connection:z.uuid(),prompt:z.string().trim().min(1).max(16000),confirmed:z.literal(true)}).strict().meta({id:"CrewDispatch"});
export type CrewDispatch=z.infer<typeof CrewDispatch>;
export const CrewDispatchReceipt=z.object({id:z.uuid(),state:z.enum(["accepted","uncertain"]),url:z.url().max(4096).nullable()}).strict().meta({id:"CrewDispatchReceipt"});
export type CrewDispatchReceipt=z.infer<typeof CrewDispatchReceipt>;
export const CrewLink=z.object({url:z.url().max(4096)}).strict().meta({id:"CrewLink"});
export const CrewCardParams=z.object({id:z.string().regex(/^cr_[a-f0-9]{32}$/)}).strict();

export const CrewNativeAction=z.object({action:z.enum(["setup","dispatch","dashboard"])}).strict();
