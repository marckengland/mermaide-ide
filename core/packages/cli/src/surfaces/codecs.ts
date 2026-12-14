import type { SurfaceKind } from "./store.ts";

export interface SurfaceInput { event: string; user: string; room: string; at: number; text?: string; action?: string; tenant?: string }
export interface SurfaceMessage { text: string; buttons?: { id: string; label: string }[] }
export const record = (value: unknown): Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {};
const identifier = (value: unknown): string => typeof value === "string" && /^[A-Za-z0-9_.:-]{1,120}$/.test(value) ? value : typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? String(value) : "";

/** Only authenticated provider transports call this decoder; no provider field names a Core session. */
export function decodeSurface(kind: SurfaceKind, input: unknown, now: number): SurfaceInput | undefined {
  const root = record(input); let event = "", user = "", room = "", at = now, text: unknown, action: unknown, tenant: string | undefined;
  if (kind === "telegram") {
    event = identifier(root.update_id); const callback = record(root.callback_query), message = record(callback.message ?? root.message);
    const from = record(callback.from ?? message.from), chat = record(message.chat);
    user = identifier(from.id); room = identifier(chat.id);
    if (chat.type !== "private" || user !== room || from.is_bot !== false) return;
    if (root.callback_query) action = callback.data;
    else { text = message.text; at = typeof message.date === "number" ? message.date * 1000 : NaN; }
  } else if (kind === "slack") {
    const payload = record(root.payload); tenant = identifier(payload.team_id ?? record(payload.team).id);
    if (!tenant) return;
    if (root.type === "events_api") {
      const message = record(payload.event); if (message.type !== "message" || message.channel_type !== "im" || message.subtype !== undefined || message.bot_id !== undefined) return;
      event = identifier(payload.event_id); user = identifier(message.user); room = identifier(message.channel); text = message.text; at = Number(payload.event_time) * 1000;
    } else if (root.type === "interactive" && payload.type === "block_actions") {
      if (!Array.isArray(payload.actions) || payload.actions.length !== 1) return;
      const button = record(payload.actions[0]); event = identifier(root.envelope_id); user = identifier(record(payload.user).id); room = identifier(record(payload.channel).id); action = button.value; at = Number(button.action_ts) * 1000;
    } else return;
    if (!/^D[A-Z0-9]{5,30}$/.test(room) || !/^[UW][A-Z0-9]{5,30}$/.test(user)) return;
  } else {
    if (root.op !== 0) return; const data = record(root.d);
    if (data.guild_id !== undefined || data.member !== undefined) return;
    event = identifier(data.id); room = identifier(data.channel_id);
    if (root.t === "MESSAGE_CREATE") { const author = record(data.author); if (author.bot === true || data.webhook_id !== undefined) return; user = identifier(author.id); text = data.content; at = typeof data.timestamp === "string" ? Date.parse(data.timestamp) : NaN; }
    else if (root.t === "INTERACTION_CREATE" && data.type === 3) { const author = record(data.user); if (author.bot === true) return; user = identifier(author.id); action = record(data.data).custom_id; }
    else return;
  }
  if (!event || !user || !room || !Number.isFinite(at) || (kind !== "slack" && (!/^\d+$/.test(user) || !/^\d+$/.test(room)))) return;
  if (action !== undefined) { if (typeof action !== "string" || !/^[a-f0-9]{32}$/.test(action)) return; return { event, user, room, at, action, ...(tenant ? { tenant } : {}) }; }
  if (typeof text !== "string" || !text.trim() || text.length > 8000) return;
  return { event, user, room, at, text, ...(tenant ? { tenant } : {}) };
}

/** No Markdown parsing, mentions, automatic previews or provider URL fields from model content. */
export function encodeSurface(kind: SurfaceKind, room: string, message: SurfaceMessage): Record<string, unknown> {
  const buttons = message.buttons ?? [];
  if (message.text.length > 1900 || buttons.length > 5) throw new Error("Messaging preview exceeds its limit.");
  if (kind === "telegram") return { chat_id: room, text: message.text, link_preview_options: { is_disabled: true }, ...(buttons.length ? { reply_markup: { inline_keyboard: [buttons.map(b => ({ text: b.label, callback_data: b.id }))] } } : {}) };
  if (kind === "slack") return { channel: room, unfurl_links: false, unfurl_media: false, blocks: [{ type: "section", text: { type: "plain_text", text: message.text } }, ...(buttons.length ? [{ type: "actions", elements: buttons.map(b => ({ type: "button", text: { type: "plain_text", text: b.label }, action_id: b.id, value: b.id })) }] : [])] };
  return { content: message.text, allowed_mentions: { parse: [] }, flags: 4, ...(buttons.length ? { components: [{ type: 1, components: buttons.map(b => ({ type: 2, style: 2, label: b.label, custom_id: b.id })) }] } : {}) };
}
