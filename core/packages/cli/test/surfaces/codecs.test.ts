import { expect, it } from "vitest";
import { decodeSurface, encodeSurface } from "../../src/surfaces/codecs.ts";

const now = Date.parse("2026-11-09T00:00:00Z");
const telegram = { update_id: 7, message: { message_id: 3, date: now / 1000, from: { id: 123, is_bot: false }, chat: { id: 123, type: "private" }, text: "new inspect project" } };
const slack = { type: "events_api", envelope_id: "env1", payload: { team_id: "T12345", event_id: "Ev1", event_time: now / 1000, event: { type: "message", channel_type: "im", channel: "D12345", user: "U12345", ts: "1794182400.1", text: "new inspect project" } } };
const discord = { op: 0, t: "MESSAGE_CREATE", s: 2, d: { id: "123456789012345678", channel_id: "987654321098765432", timestamp: new Date(now).toISOString(), author: { id: "456789012345678901", bot: false }, content: "new inspect project" } };

it("decodes real private human messages and ignores bots, groups, edits and malformed payloads", () => {
  expect(decodeSurface("telegram", telegram, now)).toMatchObject({ event: "7", user: "123", room: "123", text: "new inspect project", at: now });
  expect(decodeSurface("slack", slack, now)).toMatchObject({ event: "Ev1", user: "U12345", room: "D12345", tenant: "T12345" });
  expect(decodeSurface("discord", discord, now)).toMatchObject({ event: "123456789012345678", user: "456789012345678901", room: "987654321098765432" });
  for (const message of [{ ...telegram.message, chat: { id: -1, type: "group" } }, { ...telegram.message, from: { id: 124, is_bot: false } }, { ...telegram.message, from: { id: 123, is_bot: true } }]) expect(decodeSurface("telegram", { ...telegram, message }, now)).toBeUndefined();
  expect(decodeSurface("slack", { ...slack, payload: { ...slack.payload, event: { ...slack.payload.event, channel_type: "channel" } } }, now)).toBeUndefined();
  expect(decodeSurface("slack", { ...slack, payload: { ...slack.payload, event: { ...slack.payload.event, subtype: "message_changed" } } }, now)).toBeUndefined();
  expect(decodeSurface("discord", { ...discord, d: { ...discord.d, guild_id: "1" } }, now)).toBeUndefined();
  expect(decodeSurface("discord", { ...discord, d: { ...discord.d, author: { ...discord.d.author, bot: true } } }, now)).toBeUndefined();
  expect(decodeSurface("telegram", { update_id: 1, edited_message: telegram.message }, now)).toBeUndefined();
  expect(decodeSurface("slack", {}, now)).toBeUndefined();
});

it("decodes opaque button values without letting callback fields select a Core route", () => {
  const action = "a".repeat(32);
  expect(decodeSurface("telegram", { update_id: 9, callback_query: { id: "query", from: { id: 123, is_bot: false }, data: action, message: telegram.message } }, now)).toMatchObject({ event: "9", action, user: "123", room: "123" });
  expect(decodeSurface("slack", { type: "interactive", envelope_id: "env2", payload: { type: "block_actions", user: { id: "U12345" }, team: { id: "T12345" }, channel: { id: "D12345" }, actions: [{ value: action, action_ts: String(now / 1000) }] } }, now)).toMatchObject({ event: "env2", action, tenant: "T12345" });
  expect(decodeSurface("discord", { op: 0, t: "INTERACTION_CREATE", d: { id: "123456789012345679", type: 3, channel_id: discord.d.channel_id, user: discord.d.author, data: { custom_id: action } } }, now)).toMatchObject({ event: "123456789012345679", action });
  expect(decodeSurface("telegram", { update_id: 10, callback_query: { id: "query", from: { id: 124, is_bot: false }, data: action, message: telegram.message } }, now)).toBeUndefined();
});

it("renders plaintext with opaque provider buttons, no mentions and no automatic unfurls", () => {
  const message = { text: "Result <@everyone> @everyone", buttons: [{ id: "a".repeat(32), label: "Allow once" }] };
  expect(encodeSurface("telegram", "123", message)).toMatchObject({ chat_id: "123", text: message.text, link_preview_options: { is_disabled: true }, reply_markup: { inline_keyboard: [[{ text: "Allow once", callback_data: "a".repeat(32) }]] } });
  expect(encodeSurface("slack", "D12345", message)).toMatchObject({ channel: "D12345", unfurl_links: false, unfurl_media: false, blocks: [{ type: "section", text: { type: "plain_text", text: message.text } }, { type: "actions", elements: [{ type: "button", value: "a".repeat(32) }] }] });
  expect(encodeSurface("discord", "987", message)).toMatchObject({ content: message.text, allowed_mentions: { parse: [] }, flags: 4, components: [{ type: 1, components: [{ type: 2, custom_id: "a".repeat(32), label: "Allow once" }] }] });
});

it("lets Slack derive screen-reader context from the complete plain-text blocks", () => {
  const payload = encodeSurface("slack", "D12345", { text: "Question: which check should run?", buttons: [{ id: "a".repeat(32), label: "Build" }] });
  expect(payload).not.toHaveProperty("text");
  expect(payload.blocks).toEqual([{ type: "section", text: { type: "plain_text", text: "Question: which check should run?" } }, { type: "actions", elements: [{ type: "button", text: { type: "plain_text", text: "Build" }, action_id: "a".repeat(32), value: "a".repeat(32) }] }]);
});
