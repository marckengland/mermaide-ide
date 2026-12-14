import { z } from "zod";
import { Attention, AttentionAnswer, AttentionId, AttentionKind, SessionId, SessionStatus, TurnChanges, TurnId } from "./schemas.ts";

export const hex32 = z.string().regex(/^[0-9a-f]{64}$/);
const fingerprint = z.string().regex(/^[0-9a-f]{16}$/);
export const CompanionRequestId = z.string().regex(/^[a-zA-Z0-9_-]{8,128}$/);
const request = { id: CompanionRequestId };
export const CompanionPushRegistration = z.discriminatedUnion("platform", [
  z.object({ platform: z.literal("apns"), token: z.string().regex(/^[0-9a-f]{64}$/) }).strict(),
  z.object({ platform: z.literal("fcm"), token: z.string().min(20).max(4096).regex(/^[A-Za-z0-9_:\-]+$/) }).strict(),
]);
export type CompanionPushRegistration = z.infer<typeof CompanionPushRegistration>;
const deviceName = z.string().trim().min(1).max(80).regex(/^[^\p{Cc}\p{Cf}]+$/u);
export const CompanionRequest = z.discriminatedUnion("type", [
  z.object({ ...request, type: z.literal("identify"), name: deviceName }).strict(),
  z.object({ ...request, type: z.literal("register_push"), registration: CompanionPushRegistration }).strict(),
  z.object({ ...request, type: z.literal("list_sessions"), cursor: z.string().max(256).optional() }).strict(),
  z.object({ ...request, type: z.literal("read_session"), sessionId: SessionId, before: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional() }).strict(),
  z.object({ ...request, type: z.literal("attach"), sessionId: SessionId, target: z.enum(["phone", "desktop"]).default("phone") }).strict(),
  z.object({ ...request, type: z.literal("submit_reply"), sessionId: SessionId, text: z.string().min(1).max(10_000) }).strict(),
  z.object({ ...request, type: z.literal("stop"), sessionId: SessionId }).strict(),
  z.object({ ...request, type: z.literal("answer_attention"), sessionId: SessionId, attentionId: AttentionId, answer: AttentionAnswer.strict(), reviewDigest: hex32 }).strict(),
]);
export type CompanionRequest = z.infer<typeof CompanionRequest>;

export const PairingKeys = z.object({ version: z.literal(1), relayUrl: z.string().max(2048), routeId: hex32, relayToken: hex32, secret: hex32 }).strict();
export type PairingKeys = z.infer<typeof PairingKeys>;
export const PairingOffer = PairingKeys.extend({ expiresAt: z.number().int().nonnegative() });
export type PairingOffer = z.infer<typeof PairingOffer>;
export const ServerHello = z.object({ version: z.literal(1), routeId: hex32, nonce: hex32, auth: hex32 }).strict();
export type ServerHello = z.infer<typeof ServerHello>;
export const PhoneHello = z.object({ version: z.literal(1), routeId: hex32, serverNonce: hex32, nonce: hex32, auth: hex32 }).strict();
export type PhoneHello = z.infer<typeof PhoneHello>;
export const ServerFinish = z.object({ version: z.literal(1), connectionId: hex32, auth: hex32 }).strict();
export type ServerFinish = z.infer<typeof ServerFinish>;
export const EncryptedFrame = z.object({ version: z.literal(1), routeId: hex32, connectionId: hex32, sequence: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER), nonce: z.string().regex(/^[0-9a-f]{48}$/), body: z.string().min(32).max(60_032).regex(/^(?:[0-9a-f]{2})+$/) }).strict();
export type EncryptedFrame = z.infer<typeof EncryptedFrame>;
export const CompanionPacket = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("knock"), nonce: hex32 }).strict(),
  z.object({ kind: z.literal("hello"), hello: ServerHello }).strict(),
  z.object({ kind: z.literal("phone"), hello: PhoneHello }).strict(),
  z.object({ kind: z.literal("finish"), finish: ServerFinish }).strict(),
  z.object({ kind: z.literal("frame"), frame: EncryptedFrame }).strict(),
  z.object({ kind: z.literal("wake"), nonce: hex32 }).strict(),
]);
export type CompanionPacket = z.infer<typeof CompanionPacket>;
export const MAX_FRAME_BYTES = 65_536;

export const CompanionDevice = z.object({ name: deviceName, fingerprint }).strict();
export type CompanionDevice = z.infer<typeof CompanionDevice>;
export const CompanionStatus = z.object({ version: z.literal(1), state: z.enum(["off", "offered", "pending", "paired"]), relayUrl: z.string().max(2048).nullable(), routeId: hex32.nullable(), device: CompanionDevice.nullable(), expiresAt: z.number().int().nonnegative().nullable(), connected: z.boolean() }).strict();
export type CompanionStatus = z.infer<typeof CompanionStatus>;
export const CompanionRevokeRequest = z.object({ routeId: hex32.optional() }).strict().default({});
export const CompanionPairRequest = z.object({ relayUrl: z.string().min(1).max(2048) }).strict();
export const CompanionPairResponse = z.object({ offer: PairingOffer }).strict();
export const CompanionConfirmRequest = z.object({ routeId: hex32, fingerprint, approved: z.boolean() }).strict();
export const CompanionHandoffRequest = z.object({ sessionId: SessionId }).strict();

export const CompanionSessionSummary = z.object({ id: SessionId, title: z.string().max(200), status: SessionStatus, pinned: z.boolean(), updatedAt: z.iso.datetime() }).strict();
export type CompanionSessionSummary = z.infer<typeof CompanionSessionSummary>;
export const CompanionSessionList = z.object({ sessions: z.array(CompanionSessionSummary).max(20), cursor: z.string().max(256).nullable() }).strict();
export type CompanionSessionList = z.infer<typeof CompanionSessionList>;
export const CompanionMessage = z.object({ turnId: TurnId, ordinal: z.number().int().positive(), role: z.enum(["user", "assistant"]), text: z.string().max(2000), truncated: z.boolean(), createdAt: z.iso.datetime() }).strict();
export type CompanionMessage = z.infer<typeof CompanionMessage>;
export const CompanionMessagePage = z.object({ messages: z.array(CompanionMessage).max(8), before: z.number().int().positive().nullable() }).strict();
export type CompanionMessagePage = z.infer<typeof CompanionMessagePage>;
export const CompanionAttentionPreview = z.discriminatedUnion("reviewable", [
  z.object({ reviewable: z.literal(true), card: Attention, reviewDigest: hex32, changes: TurnChanges.optional() }).strict(),
  z.object({ reviewable: z.literal(false), id: AttentionId, kind: AttentionKind, reason: z.enum(["too_large", "unsupported"]) }).strict(),
]);
export const CompanionSessionSnapshot = z.object({ session: CompanionSessionSummary, history: CompanionMessagePage, attention: z.array(CompanionAttentionPreview).max(10), moreAttention: z.boolean() }).strict();
export type CompanionSessionSnapshot = z.infer<typeof CompanionSessionSnapshot>;
export const CompanionReply = z.discriminatedUnion("type", [
  z.object({ type: z.literal("pairing"), id: CompanionRequestId.nullable(), state: z.enum(["pending", "paired"]), device: CompanionDevice }).strict(),
  z.object({ type: z.literal("registered"), id: CompanionRequestId }).strict(),
  z.object({ type: z.literal("sessions"), id: CompanionRequestId, data: CompanionSessionList }).strict(),
  z.object({ type: z.literal("session"), id: CompanionRequestId, data: CompanionSessionSnapshot }).strict(),
  z.object({ type: z.literal("accepted"), id: CompanionRequestId, sessionId: SessionId, turnId: TurnId.nullable() }).strict(),
  z.object({ type: z.literal("error"), id: CompanionRequestId.nullable(), code: z.enum(["not_paired", "not_found", "stale", "unavailable", "invalid", "busy"]) }).strict(),
  z.object({ type: z.literal("changed"), sessionId: SessionId.nullable() }).strict(),
  z.object({ type: z.literal("handoff"), sessionId: SessionId }).strict(),
]);
export type CompanionReply = z.infer<typeof CompanionReply>;
