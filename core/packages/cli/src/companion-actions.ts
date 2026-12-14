import { createHash } from "node:crypto";
import { CompanionReply, CompanionRequest, CompanionRequestId, type Attention, type AttentionAnswer, type AttentionId, type CoreClient, type SessionId, type TurnChanges, type TurnId } from "@mermaide/protocol";
import type { createCompanionReader } from "@mermaide/storage";

export interface CompanionRuntime {
  submit(sessionId: SessionId, text: string, operationKey: string): Promise<TurnId>;
  end(sessionId: SessionId): Promise<void>;
  attention(sessionId: SessionId): Promise<Attention[]>;
  review(sessionId: SessionId, turnId: TurnId): Promise<TurnChanges | undefined>;
  answer(id: AttentionId, answer: AttentionAnswer): Promise<void>;
}
const unavailable = () => new Error("Companion Core operation is unavailable.");
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

/** All mutations use existing Core routes, including their permissions and durable operation keys. */
export function createCompanionRuntime(client: CoreClient): CompanionRuntime {
  return {
    async submit(id, text, operationKey) { const result = await client.call("createTurn", { params: { id }, body: { prompt: text, operationKey } }); if (!result.ok || result.value.sessionId !== id) throw unavailable(); return result.value.id; },
    async end(id) { const result = await client.call("endSession", { params: { id } }); if (!result.ok || result.value.sessionId !== id) throw unavailable(); },
    async attention(sessionId) { const result = await client.call("listAttention", { query: { session: sessionId, status: "pending" } }); if (!result.ok) throw unavailable(); return result.value.attention; },
    async review(id, turn) { try { const result = await client.call("getTurnDiff", { params: { id, turn } }); return result.ok && result.value.sessionId === id && result.value.turnId === turn ? result.value : undefined; } catch { return undefined; } },
    async answer(id, answer) { const result = await client.call("answerAttention", { params: { id }, body: { ...(answer.optionId === null ? {} : { optionId: answer.optionId }), ...(answer.text === null ? {} : { text: answer.text }) } }); if (!result.ok || result.value.id !== id || result.value.status !== "answered") throw unavailable(); },
  };
}

export function createCompanionActions(options: {
  routeId: string;
  reader: ReturnType<typeof createCompanionReader>;
  runtime: CompanionRuntime;
  trusted: () => boolean;
  desktopHandoff: (sessionId: SessionId) => void;
}) {
  type Preview = Extract<CompanionReply, { type: "session" }>["data"]["attention"][number];
  async function preview(card: Attention, budget: number): Promise<Preview> {
    let changes: TurnChanges | undefined;
    if (card.kind === "review") {
      if (!card.turnId) return { reviewable: false, id: card.id, kind: card.kind, reason: "unsupported" };
      changes = await options.runtime.review(card.sessionId, card.turnId);
      if (!changes || changes.sessionId !== card.sessionId || changes.turnId !== card.turnId || !changes.checkpoint || changes.skipped.length > 0 || changes.files.some(file => file.binary)) return { reviewable: false, id: card.id, kind: card.kind, reason: "unsupported" };
    }
    const value = { card, changes: changes ?? null };
    if (Buffer.byteLength(JSON.stringify(value)) > budget) return { reviewable: false, id: card.id, kind: card.kind, reason: "too_large" };
    return { reviewable: true, card, reviewDigest: digest(value), ...(changes ? { changes } : {}) };
  }
  const error = (id: string | null, code: Extract<CompanionReply, { type: "error" }>["code"]): CompanionReply => ({ type: "error", id, code });

  async function dispatch(input: unknown): Promise<CompanionReply> {
    const parsed = CompanionRequest.safeParse(input);
    const maybeId = CompanionRequestId.safeParse(typeof input === "object" && input !== null && "id" in input ? input.id : null);
    if (!parsed.success) return error(maybeId.success ? maybeId.data : null, "invalid");
    const request = parsed.data, id = request.id;
    if (!options.trusted()) return error(id, "not_paired");
    try {
      if (request.type === "identify" || request.type === "register_push") return error(id, "invalid");
      if (request.type === "list_sessions") return { type: "sessions", id, data: options.reader.sessions(request.cursor) };
      const session = options.reader.session(request.sessionId);
      if (!session) return error(id, "not_found");
      if (request.type === "read_session") {
        const history = options.reader.messages(request.sessionId, request.before);
        if (!history) return error(id, "not_found");
        const cards = (await options.runtime.attention(request.sessionId)).filter(card => card.sessionId === request.sessionId && card.status === "pending");
        if (!options.trusted()) return error(id, "not_paired");
        const attention: Preview[] = []; let budget = 9000;
        for (const card of cards.slice(0, 10)) { const item = await preview(card, Math.max(0, budget)); budget -= Buffer.byteLength(JSON.stringify(item)); attention.push(item); }
        if (!options.trusted()) return error(id, "not_paired");
        return { type: "session", id, data: { session, history, attention, moreAttention: cards.length > 10 } };
      }
      if (request.type === "answer_attention") {
        const card = (await options.runtime.attention(request.sessionId)).find(card => card.id === request.attentionId && card.sessionId === request.sessionId && card.status === "pending");
        if (!options.trusted()) return error(id, "not_paired");
        if (!card) return error(id, "stale");
        const displayed = await preview(card, 9000);
        if (!options.trusted()) return error(id, "not_paired");
        if (!displayed.reviewable) return error(id, "unavailable");
        if (displayed.reviewDigest !== request.reviewDigest) return error(id, "stale");
        if (request.answer.optionId !== null && !card.options.some(option => option.id === request.answer.optionId) || request.answer.text !== null && (!card.allowText || !request.answer.text.trim()) || request.answer.optionId === null && request.answer.text === null) return error(id, "invalid");
        await options.runtime.answer(card.id, request.answer);
        return { type: "accepted", id, sessionId: request.sessionId, turnId: card.turnId };
      }
      if (!options.trusted()) return error(id, "not_paired");
      if (request.type === "submit_reply") {
        const operationKey = "companion-" + createHash("sha256").update(options.routeId + "\0" + request.id).digest("hex");
        const turnId = await options.runtime.submit(request.sessionId, request.text, operationKey);
        return { type: "accepted", id, sessionId: request.sessionId, turnId };
      }
      if (request.type === "stop") await options.runtime.end(request.sessionId);
      else if (request.type === "attach" && request.target === "desktop") options.desktopHandoff(request.sessionId);
      return { type: "accepted", id, sessionId: request.sessionId, turnId: null };
    } catch { return error(id, "unavailable"); }
  }
  return {
    async dispatch(input: unknown): Promise<CompanionReply> {
      const result = await dispatch(input);
      if (Buffer.byteLength(JSON.stringify(result)) > 30_000) return { type: "error", id: "id" in result ? result.id : null, code: "unavailable" };
      return CompanionReply.parse(result);
    },
  };
}
