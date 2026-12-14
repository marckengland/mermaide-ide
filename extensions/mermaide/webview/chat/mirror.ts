// A chat view's copy of the host's chat store. It applies the host's patches with the same
// `applyChatOps` the host uses, and asks for a snapshot when it hasn't got one yet or a patch
// doesn't follow the one before (the view was hidden, or loaded late).
import { applyChatOps, EMPTY_CHAT, type ChatSnapshot } from "@mermaide/protocol";
import { createStore, type StoreApi } from "zustand/vanilla";
import type { ChatHostMessage, HostChannel } from "../shared/host.ts";

export interface MirrorState {
  readonly chat: ChatSnapshot;
  /** Remount the editor on session changes except when its own first send creates a session. */
  readonly composerRevision: number;
  /** A snapshot has arrived; until then the view shows that it's connecting. */
  readonly synced: boolean;
  /** This view announces streaming text (the host picks one view). */
  readonly announce: boolean;
}

export const INITIAL_MIRROR: MirrorState = { chat: EMPTY_CHAT, composerRevision: 0, synced: false, announce: false };

/** The next state, and whether the view must ask for a snapshot. */
export function reduceMirror(state: MirrorState, message: ChatHostMessage): { readonly state: MirrorState; readonly resync: boolean } {
  switch (message.kind) {
    case "snapshot":
      return { state: { ...state, chat: message.snapshot, synced: true }, resync: false };
    case "patch": {
      const { patch } = message;
      // An old patch the snapshot already covers.
      if (state.synced && patch.rev <= state.chat.rev) return { state, resync: false };
      if (!state.synced || patch.base !== state.chat.rev) return { state, resync: true };
      return { state: { ...state, chat: { ...applyChatOps(state.chat, patch.ops), rev: patch.rev } }, resync: false };
    }
    case "announcer":
      return { state: state.announce === message.announce ? state : { ...state, announce: message.announce }, resync: false };
    case "bindDraft":
    case "compose":
      // For the composer (ChatApp), not the store.
      return { state, resync: false };
    default: {
      const _exhaustive: never = message;
      return _exhaustive;
    }
  }
}

export interface ChatMirror {
  readonly store: StoreApi<MirrorState>;
  dispose(): void;
}

/** Mirror the host's chat store. Asks for a snapshot right away. */
export function createChatMirror(host: Pick<HostChannel, "chat" | "onChat">): ChatMirror {
  const store = createStore<MirrorState>()(() => INITIAL_MIRROR);
  // One outstanding snapshot request at a time; patches that arrive meanwhile are dropped and covered by it.
  let requested = false;
  const request = () => {
    if (requested) return;
    requested = true;
    host.chat({ type: "chat.sync" });
  };
  let pendingSession: string | undefined;
  const stop = host.onChat((message) => {
    if (message.kind === "bindDraft") {
      pendingSession = message.sessionId;
      return;
    }
    if (message.kind === "snapshot") requested = false;
    const previous = store.getState();
    const next = reduceMirror(previous, message);
    if (previous.chat.activeSessionId !== next.state.chat.activeSessionId) {
      const continuing = previous.chat.activeSessionId === null && next.state.chat.activeSessionId === pendingSession;
      pendingSession = undefined;
      store.setState({ ...next.state, composerRevision: previous.composerRevision + (continuing ? 0 : 1) }, true);
    } else if (next.state !== previous) store.setState(next.state, true);
    if (next.resync) request();
  });
  request();
  return { store, dispose: stop };
}
