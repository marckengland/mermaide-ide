import { z } from "zod";
import { AttentionId, SessionId, TurnId } from "./schemas.ts";

export const AuditKind = z.enum(["core.started", "core.stopped", "core.event", "session.created", "session.ended", "turn.state", "tool.state", "attention.state", "approval.intent", "review.intent", "model.call", "model.usage", "job.intent", "monitor.check", "monitor.trigger"]);
export const AuditAction = z.enum(["read", "write", "edit", "apply_patch", "ls", "glob", "grep", "shell", "lsp", "question", "task", "todo", "webfetch", "websearch", "save_artifact", "process_start", "process_list", "process_output", "process_stop", "create", "claim", "finish", "release", "cancel", "block", "reopen", "adopt", "checkpoint", "delegate", "pause", "other"]);
export const AuditStatus = z.enum(["queued", "preparing", "calling_model", "running_tools", "awaiting_user", "awaiting_review", "completed", "failed", "interrupted", "running", "pending", "answered", "cancelled", "blocked", "waiting", "triggered", "clear", "uncertain", "approved", "denied", "succeeded", "aborted", "errored", "error", "done", "stalled", "needs_approval", "allowed", "accepted", "rejected", "other"]);
const hash = z.string().regex(/^[a-f0-9]{64}$/);
export const AuditInput = z.object({ kind: AuditKind, phase: z.enum(["intent", "observed"]), status: AuditStatus.nullable().default(null), action: AuditAction.nullable().default(null), session: SessionId.nullable().default(null), turn: TurnId.nullable().default(null), attention: AttentionId.nullable().default(null), subject: hash.nullable().default(null) }).strict();
export type AuditInput = z.input<typeof AuditInput>;
export const AuditBody = AuditInput.extend({ v: z.literal(1), seq: z.number().int().positive(), workspace: z.string().regex(/^[a-f0-9]{32}$/), at: z.iso.datetime(), prev: hash }).strict();
export const AuditRecord = AuditBody.extend({ hash }).strict().meta({ id: "AuditRecord" });
export type AuditRecord = z.infer<typeof AuditRecord>;
export const AuditHealth = z.object({ state: z.enum(["healthy", "absent", "pending", "invalid", "unavailable", "busy", "limited"]), entries: z.number().int().nonnegative(), published: z.number().int().nonnegative(), head: hash.nullable(), checked: z.number().int().nonnegative(), verification: z.enum(["full", "head"]), complete: z.boolean() }).strict().meta({ id: "AuditHealth" });
export type AuditHealth = z.infer<typeof AuditHealth>;
export const AuditQuery = z.object({ limit: z.coerce.number().int().min(1).max(100).default(50), before: z.coerce.number().int().positive().optional(), verify: z.enum(["true","false"]).default("false") }).strict();
export const AuditPage = z.object({ integrity: AuditHealth, entries: z.array(AuditRecord).max(100), next: z.number().int().positive().nullable() }).strict().meta({ id: "AuditPage" });
export type AuditPage = z.infer<typeof AuditPage>;
