import { ResearchSourceInput } from "./research.ts";
import { z } from "zod";
import { RoutingDecision, AgentName, Attention, ImageMediaType, ModelRef, ReasoningEffort, ReferenceKind, SessionId, SessionMode, SessionStatus, SteerStatus, ToolCallStatus, TurnState, TurnStop } from "./schemas.ts";

/**
 * The chat model the extension host keeps in one store and mirrors into every chat webview
 * (the sidebar view and the editor tab, R1.5). The host applies Core events to its store as
 * `ChatOp`s and relays the same ops, batched, to each view; a view applies them with the same
 * `applyChatOps`, so every copy converges on the host's state. A view that misses a batch
 * (it was hidden, or joined late) sees the gap in `base` and asks for a snapshot.
 */

/** One piece of a chat message, in the order it streamed. */
export const ChatPart = z.discriminatedUnion("type", [
  z.object({ type: z.literal("sources"), sources: z.array(ResearchSourceInput).max(100) }),
  z.object({ type: z.literal("text"), text: z.string() }),
  z.object({ type: z.literal("tool"), toolCallId: z.string().min(1), name: z.string().min(1), status: ToolCallStatus }),
  /** A recovery notice from the engine (a retry, a repaired history), shown in line. */
  z.object({ type: z.literal("notice"), kind: z.string().min(1), message: z.string() }),
  /** The model's thinking, shown collapsed (R2.10). */
  z.object({ type: z.literal("reasoning"), text: z.string() }),
  /** A message the user sent to steer the running turn, where it was sent (R2.9). */
  z.object({ type: z.literal("steer"), steerId: z.string().min(1), text: z.string(), status: SteerStatus }),
  /** A `#` reference or an image attached to the prompt (R2.6). */
  z.object({ type: z.literal("reference"), kind: ReferenceKind, label: z.string(), source: z.string() }),
  z.object({ type: z.literal("image"), name: z.string(), mediaType: ImageMediaType, bytes: z.number().int().nonnegative() }),
]);
export type ChatPart = z.infer<typeof ChatPart>;

/** A turn's prompt (`user`) or its reply (`assistant`). Sorted by the turn's ordinal, user first. */
export const ChatMessage = z.object({
  id: z.string().min(1).max(100),
  turnId: z.string().min(1),
  ordinal: z.number().int().nonnegative(),
  role: z.enum(["user", "assistant"]),
  parts: z.array(ChatPart),
  /** The turn's state, on the assistant message; null on the prompt. */
  state: TurnState.nullable(),
  error: z.string().nullable(),
  /** Why the Core stopped the turn on its own, shown as a summary card on the reply (R2.7). */
  stop: TurnStop.optional(),
  routing: z.array(RoutingDecision).optional(),
});
export type ChatMessage = z.infer<typeof ChatMessage>;

/**
 * What a session's next turns run with. `model: null` is the default role's chain; `effort: null`
 * the provider's default. `mode` is Autopilot or Supervised (R2.3, R2.4); a remembered choice from
 * before modes existed reads as Autopilot.
 */
export const ChatSelection = z.object({ model: ModelRef.nullable(), effort: ReasoningEffort.nullable(), agent: AgentName, mode: SessionMode.default("autopilot") });
export type ChatSelection = z.infer<typeof ChatSelection>;

export const ChatSessionSummary = z.object({
  id: SessionId,
  title: z.string(),
  status: SessionStatus,
  pinned: z.boolean(),
  createdAt: z.string(),
  ...ChatSelection.shape,
  /** A "Restore to here" the user can still undo: the first hidden turn and the files put back (R11.2). */
  revert: z.object({ turnId: z.string().min(1), files: z.array(z.string()) }).nullable().default(null),
});
export type ChatSessionSummary = z.infer<typeof ChatSessionSummary>;

export const ChatSnapshot = z.object({
  /** Increases by one with every batch of ops the host relays. */
  rev: z.number().int().nonnegative(),
  sessions: z.array(ChatSessionSummary),
  /** Null while the user is starting a new session (the next message creates it). */
  activeSessionId: SessionId.nullable(),
  /** The active session's messages, in order. */
  messages: z.array(ChatMessage),
  /** The host is (re)loading the active session from the Core. */
  loading: z.boolean(),
  /** The last choice, used for new sessions (R2.10). */
  defaults: ChatSelection,
  /** Pending attention cards of every session, oldest first (R2.12), so any view can answer any of them. */
  attention: z.array(Attention),
});
export type ChatSnapshot = z.infer<typeof ChatSnapshot>;

export const ChatOp = z.discriminatedUnion("op", [
  /** Add a message in its place, or replace the one with the same id. */
  z.object({ op: z.literal("upsert"), message: ChatMessage }),
  /** Streamed text: extend the message's last text part, or start one after a tool or notice. */
  z.object({ op: z.literal("append"), id: z.string().min(1), text: z.string() }),
  /** Streamed thinking: extend the message's last reasoning part, or start one. */
  z.object({ op: z.literal("appendReasoning"), id: z.string().min(1), text: z.string() }),
  z.object({ op: z.literal("sessions"), sessions: z.array(ChatSessionSummary), activeSessionId: SessionId.nullable() }),
  /** Replace every message (another session was selected, or the session was reloaded). */
  z.object({ op: z.literal("messages"), messages: z.array(ChatMessage) }),
  z.object({ op: z.literal("loading"), loading: z.boolean() }),
  z.object({ op: z.literal("defaults"), defaults: ChatSelection }),
  /** A card was raised (pending: add or replace it) or resolved (answered or cancelled: remove it). */
  z.object({ op: z.literal("attention"), attention: Attention }),
  /** Replace every pending card (after a reload). */
  z.object({ op: z.literal("attentionAll"), attention: z.array(Attention) }),
]);
export type ChatOp = z.infer<typeof ChatOp>;

export const ChatPatch = z.object({ base: z.number().int().nonnegative(), rev: z.number().int().positive(), ops: z.array(ChatOp) });
export type ChatPatch = z.infer<typeof ChatPatch>;

export const DEFAULT_SELECTION: ChatSelection = { model: null, effort: null, agent: "build", mode: "autopilot" };
export const EMPTY_CHAT: ChatSnapshot = { rev: 0, sessions: [], activeSessionId: null, messages: [], loading: false, defaults: DEFAULT_SELECTION, attention: [] };

/** Apply one card change to the pending list: pending cards are added or replaced in place, resolved ones removed. */
export function applyAttention(list: readonly Attention[], attention: Attention): Attention[] {
  const rest = list.filter((candidate) => candidate.id !== attention.id);
  if (attention.status !== "pending") return rest;
  const at = list.findIndex((candidate) => candidate.id === attention.id);
  if (at >= 0) return list.map((candidate) => (candidate.id === attention.id ? attention : candidate));
  return [...list, attention];
}

/** Messages sort by turn, and a turn's prompt comes before its reply. */
const before = (a: ChatMessage, b: ChatMessage): boolean => a.ordinal < b.ordinal || (a.ordinal === b.ordinal && a.role === "user" && b.role === "assistant");

/**
 * Where new content goes: before the steering messages still waiting for the next tool
 * boundary. They stay last until the model gets them, so they show where they're delivered,
 * not in the middle of the text that streamed after they were sent.
 */
function pendingTail(parts: readonly ChatPart[]): number {
  let at = parts.length;
  while (at > 0) {
    const part = parts[at - 1];
    if (part?.type !== "steer" || part.status !== "pending") break;
    at--;
  }
  return at;
}

/** Add a part (a tool call, a notice) before any pending steering messages. */
export function addPart(parts: readonly ChatPart[], part: ChatPart): ChatPart[] {
  if (part.type === "steer" && part.status === "pending") return [...parts, part];
  const at = pendingTail(parts);
  return [...parts.slice(0, at), part, ...parts.slice(at)];
}

/** Extend the part before the pending tail if it's of `type`, or add a new one there. */
function extend(parts: readonly ChatPart[], type: "text" | "reasoning", text: string): ChatPart[] {
  const at = pendingTail(parts);
  const last = parts[at - 1];
  if (last?.type === type) return [...parts.slice(0, at - 1), { type, text: last.text + text }, ...parts.slice(at)];
  return [...parts.slice(0, at), { type, text }, ...parts.slice(at)];
}

/** Append streamed text to a message's parts. */
export function appendText(parts: readonly ChatPart[], text: string): ChatPart[] {
  return extend(parts, "text", text);
}

/**
 * Append streamed thinking. Thinking that comes after the reply's text started belongs to a
 * new block, so a reasoning part is only extended while it's the last part.
 */
export function appendReasoning(parts: readonly ChatPart[], text: string): ChatPart[] {
  return extend(parts, "reasoning", text);
}

/** Apply ops in order. Unchanged messages keep their identity, so views re-render only what changed. */
export function applyChatOps(state: ChatSnapshot, ops: readonly ChatOp[]): ChatSnapshot {
  let messages: ChatMessage[] = state.messages;
  // Copied on the first change, then changed in place for the rest of the batch.
  let copy: ChatMessage[] | undefined;
  const writable = (): ChatMessage[] => {
    if (!copy) {
      copy = [...messages];
      messages = copy;
    }
    return copy;
  };
  // Most updates touch the newest messages, so search from the end.
  const indexOf = (id: string): number => {
    for (let index = messages.length - 1; index >= 0; index--) if (messages[index]?.id === id) return index;
    return -1;
  };
  let { sessions, activeSessionId, loading, defaults, attention } = state;
  for (const op of ops) {
    switch (op.op) {
      case "upsert": {
        const list = writable();
        const existing = indexOf(op.message.id);
        if (existing >= 0) list.splice(existing, 1);
        let at = list.length;
        for (let previous = list[at - 1]; previous && before(op.message, previous); previous = list[at - 1]) at--;
        list.splice(at, 0, op.message);
        break;
      }
      case "append": {
        const index = indexOf(op.id);
        const message = messages[index];
        if (!message || op.text === "") break;
        writable()[index] = { ...message, parts: appendText(message.parts, op.text) };
        break;
      }
      case "appendReasoning": {
        const index = indexOf(op.id);
        const message = messages[index];
        if (!message || op.text === "") break;
        writable()[index] = { ...message, parts: appendReasoning(message.parts, op.text) };
        break;
      }
      case "defaults":
        defaults = op.defaults;
        break;
      case "sessions":
        sessions = op.sessions;
        activeSessionId = op.activeSessionId;
        break;
      case "messages":
        messages = op.messages;
        copy = undefined;
        break;
      case "loading":
        loading = op.loading;
        break;
      case "attention":
        attention = applyAttention(attention, op.attention);
        break;
      case "attentionAll":
        attention = op.attention;
        break;
      default: {
        const _exhaustive: never = op;
        return _exhaustive;
      }
    }
  }
  return { rev: state.rev, sessions, activeSessionId, messages, loading, defaults, attention };
}

/** The text a message shows, parts joined (for announcements and copying). */
export function messageText(message: Pick<ChatMessage, "parts">): string {
  return message.parts.map((part) => (part.type === "text" ? part.text : "")).join("");
}
