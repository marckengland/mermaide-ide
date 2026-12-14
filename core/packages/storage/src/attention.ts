import { Attention, AttentionAnswer, type AttentionId, type SessionId, type TurnId } from "@mermaide/protocol";
import { z } from "zod";
import type { Db } from "./database.ts";
import { guarded } from "./errors.ts";

/** Attention cards (R2.12), stored so each survives a restart and is answered once. */
export interface AttentionStore {
  /** Insert a card unless one was already raised from `source`. Returns whether it was inserted. */
  insertAttention(input: { readonly attention: Attention; readonly source: string }): boolean;
  getAttention(id: AttentionId): Attention | undefined;
  attentionBySource(source: string): Attention | undefined;
  /** Oldest first. `pending: true` keeps only unresolved cards. */
  listAttention(filter: { readonly pending?: boolean; readonly sessionId?: SessionId; readonly turnId?: TurnId; readonly limit?: number }): Attention[];
  /** Answer or cancel a pending card. Only a pending one changes; returns whether it did (single use). */
  resolveAttention(input: { readonly id: AttentionId; readonly status: "answered" | "cancelled"; readonly answer: AttentionAnswer | null; readonly at: string }): boolean;
}

const json = z.string().transform((text, ctx) => {
  try {
    const value: unknown = JSON.parse(text);
    return value;
  } catch {
    ctx.addIssue({ code: "custom", message: "not valid JSON" });
    return z.NEVER;
  }
});

const AttentionRow = z
  .object({
    id: z.string(),
    session_id: z.string(),
    turn_id: z.string().nullable(),
    kind: z.string(),
    status: z.string(),
    summary: z.string(),
    options: json,
    allow_text: z.number().int(),
    detail: json,
    answer: json.nullable(),
    created_at: z.string(),
    resolved_at: z.string().nullable(),
  })
  .transform((row, ctx) => {
    const parsed = Attention.safeParse({
      id: row.id,
      sessionId: row.session_id,
      turnId: row.turn_id,
      kind: row.kind,
      status: row.status,
      summary: row.summary,
      options: row.options,
      allowText: row.allow_text !== 0,
      detail: row.detail,
      answer: row.answer,
      createdAt: row.created_at,
      resolvedAt: row.resolved_at,
    });
    if (!parsed.success) {
      ctx.addIssue({ code: "custom", message: `corrupt attention row ${row.id}: ${parsed.error.message}` });
      return z.NEVER;
    }
    return parsed.data;
  });

export function createAttentionStore(db: Db): AttentionStore {
  const statements = {
    insert: db.prepare(
      `INSERT INTO attention (id, session_id, turn_id, kind, status, source, summary, options, allow_text, detail, answer, created_at, resolved_at)
       VALUES (@id, @sessionId, @turnId, @kind, @status, @source, @summary, @options, @allowText, @detail, @answer, @createdAt, @resolvedAt)
       ON CONFLICT (source) DO NOTHING`,
    ),
    byId: db.prepare("SELECT * FROM attention WHERE id = ?"),
    bySource: db.prepare("SELECT * FROM attention WHERE source = ?"),
    list: db.prepare(
      `SELECT * FROM attention
       WHERE (@pending = 0 OR status = 'pending')
         AND (@sessionId IS NULL OR session_id = @sessionId)
         AND (@turnId IS NULL OR turn_id = @turnId)
       ORDER BY created_at, id LIMIT @limit`,
    ),
    resolve: db.prepare("UPDATE attention SET status = @status, answer = @answer, resolved_at = @at WHERE id = @id AND status = 'pending'"),
  };
  const parse = (row: unknown): Attention | undefined => (row === undefined ? undefined : AttentionRow.parse(row));
  return {
    insertAttention({ attention, source }) {
      return guarded("insert attention", () =>
        statements.insert.run({
          id: attention.id,
          sessionId: attention.sessionId,
          turnId: attention.turnId,
          kind: attention.kind,
          status: attention.status,
          source,
          summary: attention.summary,
          options: JSON.stringify(attention.options),
          allowText: attention.allowText ? 1 : 0,
          detail: JSON.stringify(attention.detail ?? null),
          answer: attention.answer === null ? null : JSON.stringify(attention.answer),
          createdAt: attention.createdAt,
          resolvedAt: attention.resolvedAt,
        }).changes === 1,
      );
    },
    getAttention(id) {
      return guarded("get attention", () => parse(statements.byId.get(id)));
    },
    attentionBySource(source) {
      return guarded("find attention by source", () => parse(statements.bySource.get(source)));
    },
    listAttention({ pending = false, sessionId, turnId, limit = 500 }) {
      return guarded("list attention", () =>
        statements.list.all({ pending: pending ? 1 : 0, sessionId: sessionId ?? null, turnId: turnId ?? null, limit }).map((row) => AttentionRow.parse(row)),
      );
    },
    resolveAttention({ id, status, answer, at }) {
      return guarded("resolve attention", () => statements.resolve.run({ id, status, answer: answer === null ? null : JSON.stringify(answer), at }).changes === 1);
    },
  };
}
