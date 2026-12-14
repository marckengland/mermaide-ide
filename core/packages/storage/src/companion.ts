import { z } from "zod";
import { CompanionMessagePage, CompanionSessionList, CompanionSessionSummary, ContentPart, SessionId, TurnId } from "@mermaide/protocol";
import type { Db } from "./database.ts";

const cursorSchema = z.object({ pinned: z.number().int().min(0).max(1), createdAt: z.iso.datetime(), id: SessionId }).strict();
const row = z.object({ id: SessionId, title: z.string().max(200), status: CompanionSessionSummary.shape.status, pinned: z.number().int().min(0).max(1), updated_at: z.iso.datetime(), created_at: z.iso.datetime() });
const messageRow = z.object({ turn_id: TurnId, ordinal: z.number().int().positive(), role: z.enum(["user", "assistant"]), content: z.string().max(12_000).nullable(), created_at: z.iso.datetime() });

function clipped(value: string, limit: number): { text: string; truncated: boolean } {
  const bytes = new TextEncoder().encode(value);
  if (bytes.length <= limit) return { text: value, truncated: false };
  let end = limit - 3; while (end > 0 && (bytes[end]! & 0xc0) === 0x80) end--;
  return { text: new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, end)) + "…", truncated: true };
}

/** Read-only phone pages use this Core's database and bound content before it enters JS. */
export function createCompanionReader(db: Db) {
  const select = "SELECT id, substr(title, 1, 200) AS title, status, pinned, created_at, updated_at FROM sessions";
  const all = db.prepare(select + " ORDER BY pinned DESC, created_at DESC, id DESC LIMIT 21");
  const older = db.prepare(select + " WHERE pinned < @pinned OR (pinned = @pinned AND (created_at < @createdAt OR (created_at = @createdAt AND id < @id))) ORDER BY pinned DESC, created_at DESC, id DESC LIMIT 21");
  const byId = db.prepare(select + " WHERE id = ?");
  const messages = db.prepare("SELECT m.turn_id, m.ordinal, m.role, CASE WHEN length(m.content) <= 12000 THEN m.content ELSE NULL END AS content, m.created_at FROM messages m JOIN turns t ON t.id = m.turn_id WHERE m.session_id = @sessionId AND m.ordinal < @before AND t.reverted_by IS NULL ORDER BY m.ordinal DESC LIMIT 9");
  const summary = (value: unknown) => { const parsed = row.parse(value); return CompanionSessionSummary.parse({ id: parsed.id, title: clipped(parsed.title, 200).text, status: parsed.status, pinned: Boolean(parsed.pinned), updatedAt: parsed.updated_at }); };
  return {
    session(id: SessionId) { const value = byId.get(id); return value === undefined ? undefined : summary(value); },
    sessions(cursor?: string): CompanionSessionList {
      let input: z.infer<typeof cursorSchema> | undefined;
      if (cursor !== undefined) { try { if (cursor.length > 256) throw new Error(); input = cursorSchema.parse(JSON.parse(cursor)); } catch { throw new Error("Invalid companion session cursor."); } }
      const rows = (input ? older.all(input) : all.all()).map(value => row.parse(value)), selected = rows.slice(0, 20), last = selected.at(-1);
      return CompanionSessionList.parse({ sessions: selected.map(summary), cursor: rows.length > 20 && last ? JSON.stringify({ pinned: last.pinned, createdAt: last.created_at, id: last.id }) : null });
    },
    messages(sessionId: SessionId, before = Number.MAX_SAFE_INTEGER): CompanionMessagePage | undefined {
      if (!Number.isSafeInteger(before) || before < 1) throw new Error("Invalid companion message cursor.");
      if (!byId.get(sessionId)) return undefined;
      const rows = messages.all({ sessionId, before }).map(value => messageRow.parse(value)), selected = rows.slice(0, 8).reverse();
      return CompanionMessagePage.parse({ messages: selected.map(value => {
        const parts = value.content === null ? null : z.array(ContentPart).parse(JSON.parse(value.content));
        const raw = parts?.flatMap(part => part.type === "text" ? [part.text] : []).join("\n") ?? "";
        const text = clipped(raw, 2000);
        return { turnId: value.turn_id, ordinal: value.ordinal, role: value.role, ...text, truncated: text.truncated || parts === null || parts.some(part => part.type !== "text"), createdAt: value.created_at };
      }), before: rows.length > 8 ? selected[0]!.ordinal : null });
    },
  };
}
