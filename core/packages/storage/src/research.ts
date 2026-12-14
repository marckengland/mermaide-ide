import { ResearchSource, ResearchSourceInput, researchSourceUrl, type SessionId, type TurnId } from "@mermaide/protocol";
import type { Db } from "./database.ts";

export interface ResearchStore {
  record(owner: { sessionId: SessionId; turnId: TurnId }, source: ResearchSourceInput): void;
  list(sessionId: SessionId): ResearchSource[];
}
/** Only host tools can append. The public API exposes read-only, session-owned metadata. */
export function createResearchStore(db: Db, options: { redact(text: string): string; now?: () => string }): ResearchStore {
  const owner = db.prepare("SELECT id FROM turns WHERE id=? AND session_id=?"), exists = db.prepare("SELECT id FROM sessions WHERE id=?"),
    count = db.prepare("SELECT COUNT(*) AS n FROM research_sources WHERE turn_id=?"),
    total = db.prepare("SELECT COUNT(*) AS n FROM research_sources WHERE session_id=?"),
    prior = db.prepare("SELECT 1 FROM research_sources WHERE turn_id=? AND url=? AND kind=?"),
    insert = db.prepare("INSERT INTO research_sources(session_id,turn_id,url,kind,title,fetched_at) VALUES (@sessionId,@turnId,@url,@kind,@title,@fetchedAt)"),
    listing = db.prepare("SELECT r.session_id AS sessionId,r.turn_id AS turnId,r.url,r.kind,r.title,r.fetched_at AS fetchedAt FROM research_sources r JOIN turns t ON t.id=r.turn_id WHERE r.session_id=? AND t.reverted_by IS NULL ORDER BY r.fetched_at,r.turn_id,r.url LIMIT 1000");
  return {
    record: db.transaction((context, value) => {
      if (!owner.get(context.turnId, context.sessionId)) throw new Error("Research source turn does not belong to this session.");
      const source = ResearchSourceInput.parse(value);
      const url = researchSourceUrl(source.url, options.redact);
      if (prior.get(context.turnId, url, source.kind)) return;
      if ((count.get(context.turnId) as { n: number }).n >= 100 || (total.get(context.sessionId) as { n: number }).n >= 1000) throw new Error("Turn research source limit reached.");
      const record = ResearchSource.parse({ ...source, sessionId: context.sessionId, turnId: context.turnId, url, title: options.redact(source.title).slice(0, 300), fetchedAt: options.now?.() ?? new Date().toISOString() });
      insert.run(record);
    }),
    list: sessionId => {
      if (!exists.get(sessionId)) throw Object.assign(new Error("No such research session."), { code: "not_found" });
      return listing.all(sessionId).map(row => { const record = ResearchSource.parse(row); return { ...record, url: researchSourceUrl(record.url, options.redact), title: options.redact(record.title) }; });
    },
  };
}
