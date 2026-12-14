import { randomBytes } from "node:crypto";
import { ApprovalId, AttentionId, SessionId, SteerId, TurnId } from "@mermaide/protocol";

const ALPHABET = "0123456789abcdefghjkmnpqrstvwxyz"; // Crockford base32, lowercase

/**
 * 26 characters: 10 of millisecond timestamp, then 16 random. Sorts by creation time.
 * Same layout as a ULID, in lowercase.
 */
export function timeSortableId(now: number): string {
  let time = "";
  let remaining = now;
  for (let i = 0; i < 10; i++) {
    time = ALPHABET.charAt(remaining % 32) + time;
    remaining = Math.floor(remaining / 32);
  }
  const bytes = randomBytes(16);
  let random = "";
  for (const byte of bytes) random += ALPHABET.charAt(byte % 32);
  return time + random;
}

export interface IdSource {
  session(): SessionId;
  turn(): TurnId;
  toolCall(): string;
  /** Unpredictable, so that holding an approval id is the capability to answer it. */
  approval(): ApprovalId;
  /** Unpredictable too: an attention id is the capability to answer the card. */
  attention(): AttentionId;
  steer(): SteerId;
}

export const defaultIds = (clock: () => number): IdSource => ({
  session: () => SessionId.parse(`ses_${timeSortableId(clock())}`),
  turn: () => TurnId.parse(`trn_${timeSortableId(clock())}`),
  steer: () => SteerId.parse(`stq_${timeSortableId(clock())}`),
  toolCall: () => `tc_${timeSortableId(clock())}`,
  approval: () => ApprovalId.parse(`apr_${randomBytes(16).toString("hex")}`),
  attention: () => AttentionId.parse(`att_${randomBytes(16).toString("hex")}`),
});
