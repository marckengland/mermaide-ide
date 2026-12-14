import { Session, SessionId as SessionIdSchema, TurnId as TurnIdSchema, type SessionId, type TurnId } from "@mermaide/protocol";
import { z } from "zod";
import type { Db } from "./database.ts";
import { guarded } from "./errors.ts";

type SessionStatus = Session["status"];

/** A database row, parsed at the boundary before it becomes a Session. */
const SessionRow = z
  .object({
    id: z.string(),
    title: z.string(),
    title_source: z.string(),
    type: z.string(),
    mode: z.string(),
    status: z.string(),
    pinned: z.number().int(),
    model: z.string().nullable(),
    effort: z.string().nullable(),
    agent: z.string(),
    created_at: z.string(),
    updated_at: z.string(),
    revert_turn_id: z.string().nullable().optional(),
    revert_files: z.string().nullable().optional(),
    revert_at: z.string().nullable().optional(),
    parent_session_id: z.string().nullable().optional(),
    parent_tool_call_id: z.string().nullable().optional(),
  })
  .transform((row, ctx) => {
    let files: unknown = [];
    try {
      files = row.revert_files ? JSON.parse(row.revert_files) : [];
    } catch {
      files = null;
    }
    const parsed = Session.safeParse({
      id: row.id,
      title: row.title,
      titleSource: row.title_source,
      type: row.type,
      mode: row.mode,
      status: row.status,
      pinned: row.pinned !== 0,
      model: row.model,
      effort: row.effort,
      agent: row.agent,
      revert: row.revert_turn_id ? { turnId: row.revert_turn_id, files, createdAt: row.revert_at } : null,
      parent: row.parent_session_id ? { sessionId: row.parent_session_id, toolCallId: row.parent_tool_call_id } : null,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    });
    if (!parsed.success) {
      ctx.addIssue({ code: "custom", message: `corrupt session row ${row.id}: ${parsed.error.message}` });
      return z.NEVER;
    }
    return parsed.data;
  });

/** The fields a session update may change. */
export type SessionPatch = Partial<Pick<Session, "title" | "titleSource" | "pinned" | "model" | "effort" | "agent" | "mode">>;

/** One message-text match from the search index. `snippet` marks matched words with \u0002 and \u0003. */
export interface MessageMatch {
  readonly sessionId: SessionId;
  readonly turnId: TurnId;
  readonly role: "user" | "assistant";
  readonly snippet: string;
  readonly rank: number;
}

const MatchRow = z.object({ session_id: SessionIdSchema, turn_id: TurnIdSchema, role: z.enum(["user", "assistant"]), snippet: z.string(), rank: z.number() });

export interface SessionStore {
  insert(session: Session): void;
  get(id: SessionId): Session | undefined;
  /** Pinned sessions first, then newest first. */
  list(): Session[];
  setStatus(id: SessionId, status: SessionStatus, updatedAt: string): void;
  /** Change the given fields. Returns false when there's no such session. */
  update(id: SessionId, patch: SessionPatch, updatedAt: string): boolean;
  /** The subagent session a `task` tool call started, if any (R9.2). */
  childOf(toolCallId: string): Session | undefined;
  /** Sessions whose title contains `text` (case-insensitive for ASCII), pinned first, then newest. */
  searchTitles(text: string, limit: number): Session[];
  /** Best message matches for an FTS5 query, best first. */
  searchMessages(match: string, limit: number): MessageMatch[];
}

/** Escape `%`, `_`, and `\` for a LIKE pattern with `ESCAPE '\'`. */
const likeEscape = (text: string): string => text.replace(/[\\%_]/g, (char) => `\\${char}`);

export function createSessionStore(db: Db): SessionStore {
  // Each session with the rewind it can still undo, if any.
  const select = "SELECT s.*, r.turn_id AS revert_turn_id, r.files AS revert_files, r.created_at AS revert_at FROM sessions s LEFT JOIN session_reverts r ON r.session_id = s.id";
  const insert = db.prepare(
    `INSERT INTO sessions (id, title, title_source, type, mode, status, pinned, model, effort, agent, created_at, updated_at, parent_session_id, parent_tool_call_id)
     VALUES (@id, @title, @titleSource, @type, @mode, @status, @pinned, @model, @effort, @agent, @createdAt, @updatedAt, @parentSessionId, @parentToolCallId)`,
  );
  const byId = db.prepare(`${select} WHERE s.id = ?`);
  const all = db.prepare(`${select} ORDER BY s.pinned DESC, s.created_at DESC, s.id DESC`);
  const status = db.prepare("UPDATE sessions SET status = ?, updated_at = ? WHERE id = ?");
  const update = db.prepare(
    `UPDATE sessions SET
       title = COALESCE(@title, title),
       title_source = COALESCE(@titleSource, title_source),
       pinned = COALESCE(@pinned, pinned),
       model = CASE WHEN @setModel = 1 THEN @model ELSE model END,
       effort = CASE WHEN @setEffort = 1 THEN @effort ELSE effort END,
       agent = COALESCE(@agent, agent),
       mode = COALESCE(@mode, mode),
       updated_at = @updatedAt
     WHERE id = @id`,
  );
  const byParentCall = db.prepare(`${select} WHERE s.parent_tool_call_id = ?`);
  const titles = db.prepare(`${select} WHERE s.title LIKE ? ESCAPE '\\' ORDER BY s.pinned DESC, s.created_at DESC, s.id DESC LIMIT ?`);
  const messages = db.prepare(
    `SELECT session_id, turn_id, role, snippet(message_search, 0, char(2), char(3), '…', 16) AS snippet, bm25(message_search) AS rank
     FROM message_search WHERE message_search MATCH ? ORDER BY rank LIMIT ?`,
  );

  return {
    insert(session) {
      const { revert: _revert, parent, ...row } = session;
      guarded("insert session", () => insert.run({ ...row, pinned: row.pinned ? 1 : 0, parentSessionId: parent?.sessionId ?? null, parentToolCallId: parent?.toolCallId ?? null }));
    },
    setStatus(id, next, updatedAt) {
      guarded("set session status", () => status.run(next, updatedAt, id));
    },
    update(id, patch, updatedAt) {
      return guarded("update session", () =>
        update.run({
          id,
          updatedAt,
          title: patch.title ?? null,
          titleSource: patch.titleSource ?? null,
          pinned: patch.pinned === undefined ? null : patch.pinned ? 1 : 0,
          setModel: patch.model === undefined ? 0 : 1,
          model: patch.model ?? null,
          setEffort: patch.effort === undefined ? 0 : 1,
          effort: patch.effort ?? null,
          agent: patch.agent ?? null,
          mode: patch.mode ?? null,
        }).changes === 1,
      );
    },
    get(id) {
      const row: unknown = guarded("get session", () => byId.get(id));
      return row === undefined ? undefined : SessionRow.parse(row);
    },
    childOf(toolCallId) {
      const row: unknown = guarded("get subagent session", () => byParentCall.get(toolCallId));
      return row === undefined ? undefined : SessionRow.parse(row);
    },
    list() {
      const rows: unknown[] = guarded("list sessions", () => all.all());
      return rows.map((row) => SessionRow.parse(row));
    },
    searchTitles(text, limit) {
      const rows: unknown[] = guarded("search session titles", () => titles.all(`%${likeEscape(text)}%`, limit));
      return rows.map((row) => SessionRow.parse(row));
    },
    searchMessages(match, limit) {
      const rows: unknown[] = guarded("search messages", () => messages.all(match, limit));
      return rows.map((row) => {
        const parsed = MatchRow.parse(row);
        return { sessionId: parsed.session_id, turnId: parsed.turn_id, role: parsed.role, snippet: parsed.snippet, rank: parsed.rank };
      });
    },
  };
}
