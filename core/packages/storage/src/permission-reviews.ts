import { z } from "zod";
import { SessionId, TurnId } from "@mermaide/protocol";
import type { Db } from "./database.ts";

const PermissionReviewInput = z.object({
  sessionId: SessionId,
  turnId: TurnId,
  toolCallId: z.string().min(1).max(256),
  decision: z.enum(["approve", "deny", "unavailable"]),
  reason: z.string().min(1).max(1024),
  model: z.string().min(1).max(512).nullable(),
  actionHash: z.string().regex(/^[a-f0-9]{64}$/),
  policyHash: z.string().regex(/^[a-f0-9]{64}$/),
  maxDenials: z.number().int().positive(),
  at: z.iso.datetime(),
}).strict();

export type PermissionReviewInput = z.infer<typeof PermissionReviewInput>;
/** Sanitized audit facts only: a receipt never grants execution authority. */
export type PermissionReviewReceipt = PermissionReviewInput;
export interface PermissionReviewState {
  readonly denials: number;
  readonly disabled: boolean;
}
export interface PermissionReviewStore {
  state(sessionId: SessionId): PermissionReviewState | undefined;
  receipt(toolCallId: string): PermissionReviewReceipt | undefined;
  /** The caller redacts secrets from the reason before recording it. */
  record(input: PermissionReviewInput): PermissionReviewState;
}

const StateRow = z.object({ denials: z.number().int().nonnegative(), disabled: z.union([z.literal(0), z.literal(1)]) });
const ReceiptRow = z.object({ data: z.string() });

export function createPermissionReviewStore(db: Db): PermissionReviewStore {
  const readState = db.prepare("SELECT denials, disabled FROM permission_review_state WHERE session_id = ?");
  const readReceipt = db.prepare("SELECT data FROM permission_review_receipts WHERE tool_call_id = ?");
  const insertReceipt = db.prepare("INSERT INTO permission_review_receipts (tool_call_id, session_id, turn_id, data) VALUES (?, ?, ?, ?)");
  const writeState = db.prepare(`INSERT INTO permission_review_state (session_id, denials, disabled) VALUES (?, ?, ?)
    ON CONFLICT(session_id) DO UPDATE SET denials = excluded.denials, disabled = excluded.disabled`);
  const state = (sessionId: SessionId): PermissionReviewState | undefined => {
    const raw = readState.get(sessionId);
    if (raw === undefined) return undefined;
    const row = StateRow.parse(raw);
    return { denials: row.denials, disabled: row.disabled === 1 };
  };
  const receipt = (toolCallId: string): PermissionReviewReceipt | undefined => {
    const raw = readReceipt.get(toolCallId);
    return raw === undefined ? undefined : PermissionReviewInput.parse(JSON.parse(ReceiptRow.parse(raw).data) as unknown);
  };
  const record = db.transaction((input: PermissionReviewInput): PermissionReviewState => {
    const prior = receipt(input.toolCallId);
    if (prior !== undefined) {
      if (JSON.stringify(prior) !== JSON.stringify(input)) throw new Error("A permission review receipt cannot change its facts or owner.");
      const current = state(input.sessionId);
      if (current === undefined) throw new Error("Permission review receipt has no session state.");
      return current;
    }
    // Composite foreign keys validate the complete owner chain before state changes.
    insertReceipt.run(input.toolCallId, input.sessionId, input.turnId, JSON.stringify(input));
    const before = state(input.sessionId);
    const denials = (before?.denials ?? 0) + (input.decision === "deny" ? 1 : 0);
    const disabled = before?.disabled === true || denials >= input.maxDenials;
    writeState.run(input.sessionId, denials, disabled ? 1 : 0);
    return { denials, disabled };
  });
  return { state, receipt, record: (input) => record.immediate(PermissionReviewInput.parse(input)) };
}
