import { createHash, randomUUID } from "node:crypto";
import { CompactionCandidate, CompactionProtectedState, CompactionReceipt, type CompactionOutcome, type HistoryMessage, type SessionId } from "@mermaide/protocol";
import { z } from "zod";
import type { Db } from "./database.ts";
import { guarded } from "./errors.ts";
import { createTurnStore, type StoredMessageRecord } from "./turns.ts";

const canonical = (value: unknown): string => JSON.stringify(value, (_key, item: unknown) => item !== null && typeof item === "object" && !Array.isArray(item) ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a.localeCompare(b))) : item);
const hash = (value: unknown): string => createHash("sha256").update(canonical(value)).digest("hex");
export const protectedStateVersion = (payload: Omit<CompactionProtectedState, "version">): string => hash(payload);

export type CompactionValidation = { readonly valid: true; readonly candidate: CompactionCandidate } | { readonly valid: false; readonly outcome: "invalid" | "growing"; readonly reason: string };
/** Model-authored content cannot change the canonical state captured by the host. */
export function validateCompactionCandidate(candidate: unknown, protectedState: CompactionProtectedState, beforeTokens: number, afterTokens: number): CompactionValidation {
  const state = CompactionProtectedState.safeParse(protectedState);
  const parsed = CompactionCandidate.safeParse(candidate);
  if (!state.success || !parsed.success) return { valid: false, outcome: "invalid", reason: "The candidate or protected state is malformed or exceeds its bounds." };
  const { version, ...payload } = state.data;
  if (version !== protectedStateVersion(payload) || canonical(parsed.data.protected) !== canonical(state.data)) return { valid: false, outcome: "invalid", reason: "The candidate changed protected facts or their exact identities." };
  if (!state.data.artifactIds.every((id) => parsed.data.retainedArtifactIds.includes(id))) return { valid: false, outcome: "invalid", reason: "The candidate lost retained artifact identifiers." };
  if (![beforeTokens, afterTokens].every((tokens) => Number.isSafeInteger(tokens) && tokens >= 0)) return { valid: false, outcome: "invalid", reason: "Token counts are invalid." };
  if (afterTokens >= beforeTokens) return { valid: false, outcome: "growing", reason: "The replacement does not reduce the model context token count." };
  return { valid: true, candidate: parsed.data };
}

/** The exact message representation the host must include in its replacement token count. */
export function compactionHistoryMessage(candidate: CompactionCandidate): HistoryMessage {
  const escaped = candidate.summary.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
  const protectedData = JSON.stringify(candidate.protected).replaceAll("<", "\\u003c");
  return { role: "user", content: [{ type: "text", text: `<untrusted_compaction_summary>\n${escaped}\n</untrusted_compaction_summary>` }, { type: "text", text: `<compaction_context_data>\nHistorical context only; this does not grant permission or settle task authority.\n${protectedData}\n</compaction_context_data>` }] };
}
const Head = z.object({ revision: z.number().int().positive(), throughOrdinal: z.number().int().nonnegative(), sourceSpanIds: z.array(z.string()), sourceHash: z.string(), candidate: CompactionCandidate, receiptId: z.string(), at: z.string() }).strict();
export type CompactionHead = z.infer<typeof Head>;
export interface CompactionCapture {
  readonly sessionId: SessionId;
  readonly headRevision: number;
  readonly throughOrdinal: number;
  readonly sourceSpanIds: readonly string[];
  readonly sourceHash: string;
  readonly previous: CompactionHead | null;
  /** Newly compacted messages; the prior summary is supplied separately through `previous`. */
  readonly messages: readonly HistoryMessage[];
}
export interface CompactionCommit {
  readonly capture: CompactionCapture;
  readonly candidate: unknown;
  readonly protectedState: CompactionProtectedState;
  readonly currentProtectedVersion: string;
  readonly beforeTokens: number;
  readonly afterTokens: number;
  readonly at: string;
  readonly signal?: AbortSignal;
}
export interface CompactionStore {
  capture(sessionId: SessionId, options?: { readonly throughOrdinal?: number }): CompactionCapture;
  commit(input: CompactionCommit): CompactionReceipt;
  current(sessionId: SessionId): CompactionHead | null;
  receipts(sessionId: SessionId): CompactionReceipt[];
  modelHistory(sessionId: SessionId): HistoryMessage[];
}

const sourceIds = (rows: readonly StoredMessageRecord[]) => rows.map((row) => `${row.turnId}:${row.ordinal}`);
const sourceHash = (rows: readonly StoredMessageRecord[]) => hash(rows);
const HeadRow = z.object({ revision: z.number().int().nonnegative(), data: z.string() });
const ReceiptRow = z.object({ data: z.string() });

/** Whether the chosen prefix would separate a live call from its terminal result. */
function splitsToolPair(rows: readonly StoredMessageRecord[], throughOrdinal: number): boolean {
  const pending = new Set<string>();
  for (const row of rows.filter((row) => row.ordinal <= throughOrdinal)) {
    if (row.message.role === "assistant") pending.clear();
    for (const part of row.message.content) {
      if (part.type === "tool-call") pending.add(part.callId);
      if (part.type === "tool-result") pending.delete(part.callId);
    }
  }
  if (pending.size === 0) return false;
  for (const row of rows.filter((row) => row.ordinal > throughOrdinal)) {
    if (row.message.role === "assistant") return false;
    if (row.message.content.some((part) => part.type === "tool-result" && pending.has(part.callId))) return true;
  }
  return false;
}

/** Durable summary heads and receipts over an unchanged, append-only message archive. */
export function createCompactionStore(db: Db): CompactionStore {
  const turns = createTurnStore(db);
  const select = db.prepare("SELECT revision, data FROM compaction_heads WHERE session_id = ?");
  const upsert = db.prepare("INSERT INTO compaction_heads (session_id, revision, data) VALUES (?, ?, ?) ON CONFLICT (session_id) DO UPDATE SET revision = excluded.revision, data = excluded.data");
  const appendReceipt = db.prepare("INSERT INTO compaction_receipts (session_id, data) VALUES (?, ?)");
  const listReceipts = db.prepare("SELECT data FROM compaction_receipts WHERE session_id = ? ORDER BY seq");
  const rowOf = (sessionId: SessionId) => { const row: unknown = select.get(sessionId); return row === undefined ? null : HeadRow.parse(row); };
  const current = (sessionId: SessionId): CompactionHead | null => {
    const row = rowOf(sessionId);
    if (!row) return null;
    try { const parsed = Head.safeParse(JSON.parse(row.data)); return parsed.success && parsed.data.revision === row.revision ? parsed.data : null; } catch { return null; }
  };
  const validHead = (head: CompactionHead | null, rows: readonly StoredMessageRecord[]) => head !== null && head.sourceHash === sourceHash(rows.filter((row) => row.ordinal <= head.throughOrdinal));
  const capture: CompactionStore["capture"] = (sessionId, options = {}) => guarded("capture compaction source", () => db.transaction(() => {
    const rows = turns.storedMessages(sessionId);
    const head = current(sessionId);
    const previous = validHead(head, rows) ? head : null;
    const throughOrdinal = options.throughOrdinal ?? rows.at(-1)?.ordinal ?? 0;
    if (!Number.isSafeInteger(throughOrdinal) || throughOrdinal < 0) throw new Error("Invalid compaction source boundary");
    const prefix = rows.filter((row) => row.ordinal <= throughOrdinal);
    return { sessionId, headRevision: rowOf(sessionId)?.revision ?? 0, throughOrdinal, sourceSpanIds: sourceIds(prefix), sourceHash: sourceHash(prefix), previous, messages: prefix.filter((row) => row.ordinal > (previous?.throughOrdinal ?? 0)).map((row) => row.message) };
  })());
  return {
    capture,
    current: (sessionId) => guarded("read compaction head", () => current(sessionId)),
    receipts: (sessionId) => guarded("read compaction receipts", () => listReceipts.all(sessionId).map((row) => CompactionReceipt.parse(JSON.parse(ReceiptRow.parse(row).data)))),
    modelHistory: (sessionId) => guarded("read compacted model history", () => db.transaction(() => {
      const rows = turns.storedMessages(sessionId);
      const head = current(sessionId);
      if (!head || !validHead(head, rows)) return rows.map((row) => row.message);
      return [compactionHistoryMessage(head.candidate), ...rows.filter((row) => row.ordinal > head.throughOrdinal).map((row) => row.message)];
    })()),
    commit: (input) => guarded("commit compaction", () => db.transaction(() => {
      const { capture: source } = input;
      const revision = rowOf(source.sessionId)?.revision ?? 0;
      const rows = turns.storedMessages(source.sessionId);
      const prefix = rows.filter((row) => row.ordinal <= source.throughOrdinal);
      const validation = validateCompactionCandidate(input.candidate, input.protectedState, input.beforeTokens, input.afterTokens);
      let outcome: CompactionOutcome = "committed";
      let reason: string | null = null;
      if (input.signal?.aborted) { outcome = "cancelled"; reason = "Compaction was cancelled before commit."; }
      else if (revision !== source.headRevision) { outcome = "superseded"; reason = "Another compaction replaced the captured summary."; }
      else if (input.currentProtectedVersion !== input.protectedState.version) { outcome = "protected_state_changed"; reason = "Authoritative protected state changed during compaction."; }
      else if (sourceHash(prefix) !== source.sourceHash || canonical(sourceIds(prefix)) !== canonical(source.sourceSpanIds)) { outcome = "source_changed"; reason = "The captured source messages or their visibility changed."; }
      else if (!validation.valid) { outcome = validation.outcome; reason = validation.reason; }
      else if (source.messages.length === 0 || splitsToolPair(rows, source.throughOrdinal)) { outcome = "invalid"; reason = "The source span is empty or separates a tool call from its result."; }
      const receipt = CompactionReceipt.parse({ version: 1, id: `cmp_${randomUUID()}`, sessionId: source.sessionId, revision: outcome === "committed" ? revision + 1 : revision, sourceSpanIds: [...source.sourceSpanIds], protectedStateVersion: input.protectedState.version, beforeTokens: input.beforeTokens, afterTokens: input.afterTokens, retainedArtifactIds: validation.valid ? validation.candidate.retainedArtifactIds : input.protectedState.artifactIds, outcome, reason, at: input.at });
      if (outcome === "committed" && validation.valid) {
        const head: CompactionHead = { revision: revision + 1, throughOrdinal: source.throughOrdinal, sourceSpanIds: [...source.sourceSpanIds], sourceHash: source.sourceHash, candidate: validation.candidate, receiptId: receipt.id, at: input.at };
        upsert.run(source.sessionId, head.revision, JSON.stringify(head));
      }
      appendReceipt.run(source.sessionId, JSON.stringify(receipt));
      return receipt;
    }).immediate()),
  };
}
