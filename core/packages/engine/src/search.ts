import type { SessionId, SessionSearchHit, SessionSearchResult } from "@mermaide/protocol";
import type { SessionStore } from "@mermaide/storage";

const OPEN = "\u0002";
const CLOSE = "\u0003";

/**
 * The user's words as an FTS5 query: each word quoted (so FTS5 operators and punctuation in
 * the search box are plain text), all words required, the last one as a prefix so results
 * show up while typing. Null when there are no words to search for.
 */
export function ftsQuery(text: string): string | null {
  const words = text
    .split(/\s+/)
    .map((word) => word.replace(/[\u0000-\u001f"]/g, ""))
    .filter((word) => /[\p{L}\p{N}]/u.test(word));
  if (words.length === 0) return null;
  return words.map((word, index) => `"${word}"${index === words.length - 1 ? "*" : ""}`).join(" ");
}

/** Take the match markers out of an FTS5 snippet, keeping where each marked range was. */
export function unmark(snippet: string): { readonly text: string; readonly ranges: [number, number][] } {
  let text = "";
  const ranges: [number, number][] = [];
  let start = -1;
  for (const char of snippet) {
    if (char === OPEN) start = text.length;
    else if (char === CLOSE) {
      if (start >= 0 && text.length > start) ranges.push([start, text.length - start]);
      start = -1;
    } else text += char;
  }
  return { text, ranges };
}

/**
 * Search titles and message text (R2.11). One hit per session: its title if that matches,
 * else its best message. Pinned sessions come first, then title matches, then message matches
 * by relevance.
 */
export function searchSessions(sessions: SessionStore, text: string, limit: number): SessionSearchResult {
  const hits = new Map<SessionId, { hit: SessionSearchHit; order: number }>();
  for (const session of sessions.searchTitles(text, limit)) hits.set(session.id, { hit: { session, match: { in: "title" } }, order: 0 });
  const query = ftsQuery(text);
  if (query) {
    // A few matches per session at most, so a long session doesn't crowd out the others.
    for (const match of sessions.searchMessages(query, limit * 5)) {
      if (hits.has(match.sessionId) || hits.size >= limit * 2) continue;
      const session = sessions.get(match.sessionId);
      if (!session) continue;
      const { text: snippet, ranges } = unmark(match.snippet);
      hits.set(match.sessionId, { hit: { session, match: { in: "message", turnId: match.turnId, role: match.role, snippet, ranges } }, order: 1 + hits.size });
    }
  }
  const results = [...hits.values()]
    .sort((a, b) => Number(b.hit.session.pinned) - Number(a.hit.session.pinned) || a.order - b.order)
    .slice(0, limit)
    .map((entry) => entry.hit);
  return { results };
}
