// The chat view's state: a mirror of the host's chat store, the Core's status, the session's
// cost, and the paragraphs to announce.
import { AgentList, CatalogModelList, ChatReferenceChip, ProviderList, SessionSearchResult, TurnId, type AnswerAttentionRequest, type Attention, type ChatMessage, type ChatSelection, type ChatSessionSummary, type CoreState, type ReferenceKind } from "@mermaide/protocol";
import { useCallback, useEffect, useRef, useState } from "react";
import type { CallResult } from "../shared/host.ts";
import { z } from "zod";
import { EFFORT_ORDER, type Draft, type PickerOptions, type SendReport } from "./Composer.tsx";
import { useStore } from "zustand";
import { createStore } from "zustand/vanilla";
import { useCostStore, useTrackedCost } from "../shared/cost-store.ts";
import type { HostChannel } from "../shared/host.ts";
import { WorkspaceLinkContext } from "./Markdown.tsx";
import { CommandList, CommandResult, type CommandOutput } from "@mermaide/protocol";
import { t } from "../shared/l10n.ts";
import { ParagraphAnnouncer } from "./announcer.ts";
import { attentionText } from "./AttentionCards.tsx";
import { FocusFrame } from "./FocusFrame.tsx";
import { ChatView, type Announcement } from "./ChatView.tsx";
import { isStreaming } from "./Message.tsx";
import { useSessionTaskCost } from "./task-cost.ts";
import { useSessionContext } from "./context.ts";
import { createChatMirror, INITIAL_MIRROR, type ChatMirror, type MirrorState } from "./mirror.ts";

/** How many announcements the live region keeps (older ones have been read). */
const KEEP_ANNOUNCEMENTS = 6;
/** Replies near the end that can still be streaming. */
const WATCH_LAST = 6;

function useMirror(host: HostChannel): ChatMirror | undefined {
  const [mirror, setMirror] = useState<ChatMirror>();
  useEffect(() => {
    const created = createChatMirror(host);
    setMirror(created);
    return () => created.dispose();
  }, [host]);
  return mirror;
}

const FALLBACK = createStore<MirrorState>()(() => INITIAL_MIRROR);

/**
 * Each finished paragraph of a streaming reply, once. Every view keeps count, but only the
 * view the host picked announces, so two open chat views don't read the same paragraph twice.
 * Each text part is read on its own (a tool call between two parts ends the first one), and
 * what a session already had when it's shown isn't read, whether on opening or switching.
 */
export function useAnnouncements(options: {
  readonly messages: readonly ChatMessage[];
  readonly sessionId: string | null;
  readonly loading: boolean;
  readonly synced: boolean;
  readonly announce: boolean;
  /** Pending cards of every session: each new one is read out once (R2.12). */
  readonly attention?: readonly Attention[];
  readonly sessions?: readonly ChatSessionSummary[];
}): readonly Announcement[] {
  const { messages, sessionId, loading, synced, announce, attention = NO_CARDS, sessions = NO_SESSIONS } = options;
  const cards = useRef<{ primed: boolean; readonly seen: Set<string> }>({ primed: false, seen: new Set() });
  const reading = useRef<{ readonly session: string | null; readonly announcer: ParagraphAnnouncer; readonly seen: Set<string>; readonly failed: Set<string>; primed: boolean }>(undefined);
  const next = useRef(0);
  const [items, setItems] = useState<readonly Announcement[]>([]);
  useEffect(() => {
    // A session's history counts as read once it has loaded.
    if (!synced || loading) return;
    if (reading.current?.session !== sessionId) {
      reading.current = { session: sessionId, announcer: new ParagraphAnnouncer({ code: (lang) => (lang ? t("Code block, {0}", lang) : t("Code block")), diagram: t("Diagram") }), seen: new Set(), failed: new Set(), primed: false };
    }
    const state = reading.current;
    const fresh: string[] = [];
    for (const message of messages.slice(-WATCH_LAST)) {
      if (message.role !== "assistant") continue;
      const streaming = isStreaming(message);
      message.parts.forEach((part, index) => {
        if (part.type !== "text") return;
        const key = `${message.id}:${index}`;
        // Parts that arrive after the session was shown are read from their start.
        if (state.primed && !state.seen.has(key)) state.announcer.start(key);
        state.seen.add(key);
        fresh.push(...state.announcer.next(key, part.text, streaming && index === message.parts.length - 1));
      });
      // A steering message that never reached the model is read out once, as it happens.
      for (const part of message.parts) {
        if (part.type !== "steer" || part.status !== "dropped" || state.failed.has(part.steerId)) continue;
        state.failed.add(part.steerId);
        if (state.primed) fresh.push(t("Your message “{0}” wasn't delivered: the turn ended first.", part.text));
      }
      if (message.error && !state.failed.has(message.id)) {
        state.failed.add(message.id);
        if (state.primed) fresh.push(t("The reply failed: {0}", message.error));
      }
    }
    state.primed = true;
    if (!announce || fresh.length === 0) return;
    setItems((previous) => [...previous, ...fresh.map((text) => ({ id: ++next.current, text }))].slice(-KEEP_ANNOUNCEMENTS));
  }, [messages, sessionId, loading, synced, announce]);
  // A card that arrives while the chat is open is announced, with its session when it's another one.
  // Cards already waiting when the view opens aren't: the tray lists them.
  useEffect(() => {
    if (!synced) return;
    const state = cards.current;
    const fresh: string[] = [];
    for (const card of attention) {
      if (state.seen.has(card.id)) continue;
      state.seen.add(card.id);
      if (!state.primed) continue;
      const title = sessions.find((session) => session.id === card.sessionId)?.title || t("Untitled session");
      fresh.push(card.sessionId === sessionId ? t("Needs your attention: {0}", attentionText(card)) : t("Needs your attention in {0}: {1}", title, attentionText(card)));
    }
    state.primed = true;
    if (!announce || fresh.length === 0) return;
    setItems((previous) => [...previous, ...fresh.map((text) => ({ id: ++next.current, text }))].slice(-KEEP_ANNOUNCEMENTS));
  }, [attention, sessions, sessionId, synced, announce]);
  return items;
}

const NO_CARDS: readonly Attention[] = [];
const NO_SESSIONS: readonly ChatSessionSummary[] = [];

/**
 * The pickers' choices (R2.10): catalog models whose provider has a credential (a key, an
 * environment variable, or none needed), with the efforts each supports, and the agents.
 * Loaded when the Core is healthy, and again after a reset.
 */
export async function loadPickerOptions(host: Pick<HostChannel, "call">): Promise<PickerOptions | undefined> {
  const [models, providers, agents] = await Promise.all([host.call("listCatalogModels", {}, CatalogModelList), host.call("listProviders", {}, ProviderList), host.call("listAgents", {}, AgentList)]);
  if (!models.ok || !providers.ok || !agents.ok) return undefined;
  const usable = new Set(providers.value.providers.filter((provider) => provider.credential !== "missing").map((provider) => provider.id));
  const names = new Map(providers.value.providers.map((provider) => [provider.id, provider.name]));
  return {
    models: models.value.models
      .filter((model) => usable.has(model.provider) && model.status !== "deprecated")
      .map((model) => ({ id: model.id, label: `${names.get(model.provider) ?? model.provider}: ${model.displayName ?? model.id.slice(model.provider.length + 1)}`, efforts: EFFORT_ORDER.filter((effort) => model.capabilities?.reasoning?.includes(effort)) }))
      .sort((a, b) => a.label.localeCompare(b.label)),
    agents: agents.value.agents.map((agent) => ({ name: agent.name, description: agent.description })),
  };
}

/** The part of the host's send result the view uses (src/chat/composer.ts SendOutcome). */
const SendOutcomeShape = z.object({ kind: z.enum(["queued", "steered"]), fellBack: z.boolean().optional() });

/** A failed chat request as the text to show. */
const problem = (result: CallResult<unknown>): string | null => (result.ok ? null : result.error.message);

import { useGoalStatus } from "./goal.ts";
import { ChatDecisionsContext, useSessionDecisions } from "../decisions/chat.ts";

export function ChatApp({ host, surface }: { readonly host: HostChannel; readonly surface: "sidebar" | "editor" }) {
  const mirror = useMirror(host);
  const { chat, synced, announce, composerRevision } = useStore(mirror?.store ?? FALLBACK);
  const [core, setCore] = useState<CoreState>();
  useEffect(() => host.onStatus(setCore), [host]);
  const [options, setOptions] = useState<PickerOptions>();
  const healthy = core?.kind === "healthy";
  const [reloads, setReloads] = useState(0);
  useEffect(() => host.onReset(() => setReloads((count) => count + 1)), [host]);
  useEffect(() => {
    if (!healthy) return;
    let live = true;
    let revision = 0;
    const load = async () => {
      const request = ++revision;
      const loaded = await loadPickerOptions(host);
      if (live && request === revision) setOptions(loaded);
    };
    void load();
    const stop = host.subscribe(["config.changed", "config.quarantined"], () => void load());
    return () => {
      live = false;
      stop();
    };
  }, [host, healthy, reloads]);
  const [commands, setCommands] = useState<CommandList["commands"]>();
  const [commandsLoading, setCommandsLoading] = useState(false);
  const [commandsError, setCommandsError] = useState<string>();
  const [commandOutput, setCommandOutput] = useState<CommandOutput>();
  useEffect(() => {
    if (!healthy) { setCommands(undefined); return; }
    let live = true,generation=0;
    const load = async () => {
      const mine=++generation;
      setCommandsLoading(true);
      const result = await host.call("listCommands", {}, CommandList);
      if (!live||mine!==generation) return;
      setCommandsLoading(false);
      if (result.ok) { setCommands(result.value.commands); setCommandsError(undefined); }
      else { setCommands(undefined); setCommandsError(t("Commands could not be loaded: {0}", result.error.message)); }
    };
    void load();
    const stop = host.subscribe(["config.changed"], () => void load());
    const changed=host.onContributionsChanged?.(()=>void load());
    return () => { live = false; stop(); changed?.(); };
  }, [host, healthy, reloads]);
  const activeSessionId = chat.activeSessionId;
  useEffect(() => setCommandOutput(undefined), [activeSessionId]);
  const onSend = useCallback(
    async (draft: Draft): Promise<SendReport> => {
      const result = await host.chatCall({ type: "chat.send", sessionId: activeSessionId, text: draft.text, references: [...draft.references], images: [...draft.images], mode: draft.mode });
      if (!result.ok) return { kind: "failed", message: result.error.message };
      const command = CommandResult.safeParse(result.value);
      if (command.success) {
        setCommandOutput(command.data.kind === "output" ? command.data : undefined);
        return command.data.kind === "export" ? { kind: "sent", note: t("The session export was saved.") } : { kind: "sent" };
      }
      setCommandOutput(undefined);
      // The turn had ended before the steer arrived, so the Core queued it as the next turn.
      const outcome = SendOutcomeShape.safeParse(result.value);
      return outcome.success && outcome.data.kind === "queued" && outcome.data.fellBack ? { kind: "sent", note: t("The turn had already finished, so your message was sent as the next turn.") } : { kind: "sent" };
    },
    [host, activeSessionId],
  );
  const [failure, setFailure] = useState<string>();
  /** Run a header or picker request, and show why it failed. */
  const report = useCallback(async (request: Promise<CallResult<unknown>>) => {
    const result = await request;
    setFailure(result.ok ? undefined : result.error.message);
    return result;
  }, []);
  const onPick = useCallback(async (kind: ReferenceKind) => {
    const result = await host.chatCall({ type: "chat.pickReference", kind });
    const chip = result.ok ? ChatReferenceChip.safeParse(result.value) : undefined;
    return chip?.success ? chip.data : null;
  }, [host]);
  // References from the editor (R35.1): held here until the composer shown takes them, so a new
  // session's composer gets them even when it mounts after they arrive.
  const [incoming, setIncoming] = useState<readonly ChatReferenceChip[]>();
  useEffect(() => host.onChat((message) => {
    if (message.kind === "compose") setIncoming((held) => [...(held ?? []), ...message.references]);
  }), [host]);
  const onIncomingTaken = useCallback(() => setIncoming(undefined), []);
  const update = useCallback((patch: Partial<ChatSelection> & { readonly title?: string; readonly pinned?: boolean }) => host.chatCall({ type: "chat.updateSession", sessionId: activeSessionId, patch }), [host, activeSessionId]);
  const onSearch = useCallback(async (q: string) => {
    const result = await host.call("searchSessions", { query: { q, limit: 20 } }, SessionSearchResult);
    return result.ok ? result.value.results : result.error.message;
  }, [host]);
  // The focused view is the one that announces.
  useEffect(() => {
    const focused = () => host.chat({ type: "chat.focus" });
    window.addEventListener("focus", focused);
    if (document.hasFocus()) focused();
    return () => window.removeEventListener("focus", focused);
  }, [host]);
  const announcements = useAnnouncements({ messages: chat.messages, sessionId: chat.activeSessionId, loading: chat.loading, synced, announce, attention: chat.attention, sessions: chat.sessions });
  const onAnswer = useCallback(
    async (card: Attention, answer: AnswerAttentionRequest): Promise<string | null> => {
      const result = await host.chatCall({ type: "chat.answerAttention", attentionId: card.id, answer });
      if (result.ok) return null;
      // Answered or withdrawn elsewhere first: the card leaves this view too, so there's nothing to say.
      if (result.error.status === 409 || result.error.status === 404) return null;
      return result.error.message;
    },
    [host],
  );
  const costs = useCostStore(host);
  const cost = useTrackedCost(costs, chat.activeSessionId ? { kind: "session", id: chat.activeSessionId } : undefined);
  const task = useSessionTaskCost(host, chat.activeSessionId, healthy, reloads);
  const taskCost = useTrackedCost(costs, task?.scope);
  const model = chat.sessions.find((session) => session.id === activeSessionId)?.model ?? null;
  const context = useSessionContext(host, activeSessionId, healthy, reloads, model);
  const goal = useGoalStatus(host, activeSessionId, healthy, reloads);
  const decisions = useSessionDecisions(host, activeSessionId, healthy, reloads);
  return (
    <WorkspaceLinkContext.Provider value={(href) => { void report(host.chatCall({ type: "chat.openLink", href })); }}>
    <ChatDecisionsContext.Provider value={activeSessionId ? { host, sessionId: activeSessionId, records: decisions.records } : null}>
    {decisions.error ? <p role="status">{decisions.error}</p> : null}
    <FocusFrame host={host} surface={surface} healthy={healthy} sessionId={activeSessionId} sessions={chat.sessions} attention={chat.attention} onSelect={sessionId => host.chat({ type: "chat.select", sessionId })}>
    <ChatView
      composerRevision={composerRevision}
      chat={chat}
      synced={synced}
      core={core}
      surface={surface}
      announcements={announcements}
      cost={cost}
      context={context}
      goal={goal}
      onStopGoal={async () => {
        if (!activeSessionId) return t("Select a session first.");
        const result = await host.chatCall({ type: "chat.send", sessionId: activeSessionId, text: "/goal stop", references: [], images: [], mode: "queue" });
        return result.ok ? null : result.error.message;
      }}
      taskCost={task ? { entry: taskCost, title: task.title, complete: task.complete } : undefined}
      options={options}
      commands={commands}
      commandsLoading={commandsLoading}
      commandsError={commandsError}
      commandOutput={commandOutput}
      onCloseCommandOutput={() => setCommandOutput(undefined)}
      onOpenInCli={() => { if (activeSessionId) void report(host.chatCall({ type: "chat.openInCli", sessionId: activeSessionId })); }}
      onSelect={(sessionId) => host.chat({ type: "chat.select", sessionId })}
      onOpenInEditor={() => host.command("mermaide.chat.openInEditor")}
      onNewSession={() => host.chat({ type: "chat.newSession" })}
      onSend={onSend}
      onPick={onPick}
      incoming={incoming}
      onIncomingTaken={onIncomingTaken}
      problem={failure}
      onChoose={(patch) => void report(update(patch))}
      onRename={async (title) => problem(await update({ title }))}
      onPin={(pinned) => void report(update({ pinned }))}
      onExport={() => {
        if (activeSessionId) void report(host.chatCall({ type: "chat.export", sessionId: activeSessionId }));
      }}
      onSearch={onSearch}
      onAnswer={onAnswer}
      onRestore={(turnId) => {
        const parsed = TurnId.safeParse(turnId);
        if (activeSessionId && parsed.success) void report(host.chatCall({ type: "chat.revert", sessionId: activeSessionId, turnId: parsed.data }));
      }}
      onUndoRestore={() => {
        if (activeSessionId) void report(host.chatCall({ type: "chat.unrevert", sessionId: activeSessionId }));
      }}
      onShowChanges={() => host.command("mermaide.changes.focus")}
    />
    </FocusFrame>
    </ChatDecisionsContext.Provider>
    </WorkspaceLinkContext.Provider>
  );
}
