// Session tabs (R2.5): the sessions that are open in parallel, each with its status in words
// (working, waiting on you, done, failed) and how many cards wait on the user. A WAI-ARIA tab
// list with one tab stop: the arrow keys, Home, and End move between tabs, and Enter or Space
// shows that session. Every other session stays one pick away in the session list and search.
import type { Attention, ChatSessionSummary, SessionId, SessionStatus } from "@mermaide/protocol";
import { useRef, useState, type KeyboardEvent } from "react";
import { t } from "../shared/l10n.ts";

/** Recent sessions shown as tabs besides the pinned, running, and waiting ones. */
export const RECENT_TABS = 6;
const BUSY: ReadonlySet<SessionStatus> = new Set(["working", "awaiting_user", "awaiting_review", "interrupted"]);

export function sessionStatusLabel(status: SessionStatus): string {
  switch (status) {
    case "idle":
      return t("New");
    case "working":
      return t("Working");
    case "awaiting_user":
      return t("Waiting on you");
    case "awaiting_review":
      return t("Needs review");
    case "completed":
      return t("Done");
    case "failed":
      return t("Failed");
    case "interrupted":
      return t("Interrupted");
    default: {
      const _exhaustive: never = status;
      return _exhaustive;
    }
  }
}

/**
 * The sessions that get a tab, in the session list's order (pinned first, then newest): pinned
 * ones, the one shown, every session that's working or waiting on the user, and the most recent
 * others up to RECENT_TABS.
 */
export function tabSessions(sessions: readonly ChatSessionSummary[], activeSessionId: SessionId | null, attention: readonly Attention[]): ChatSessionSummary[] {
  const waiting = new Set(attention.map((card) => card.sessionId));
  let recent = 0;
  return sessions.filter((session) => {
    if (session.pinned || session.id === activeSessionId || BUSY.has(session.status) || waiting.has(session.id)) return true;
    recent += 1;
    return recent <= RECENT_TABS;
  });
}

export interface SessionTabsProps {
  readonly sessions: readonly ChatSessionSummary[];
  readonly activeSessionId: SessionId | null;
  readonly attention: readonly Attention[];
  /** The element the tabs control (the message area). */
  readonly panelId: string;
  readonly onSelect: (session: SessionId) => void;
}

export function SessionTabs({ sessions, activeSessionId, attention, panelId, onSelect }: SessionTabsProps) {
  const tabs = tabSessions(sessions, activeSessionId, attention);
  const refs = useRef(new Map<string, HTMLButtonElement>());
  // The tab stop: the shown session's tab, or the one the arrow keys last reached.
  const [focusId, setFocusId] = useState<string | null>(null);
  const stop = tabs.find((session) => session.id === focusId)?.id ?? tabs.find((session) => session.id === activeSessionId)?.id ?? tabs[0]?.id;
  if (tabs.length === 0) return null;
  const counts = new Map<string, number>();
  for (const card of attention) counts.set(card.sessionId, (counts.get(card.sessionId) ?? 0) + 1);
  const move = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    const last = tabs.length - 1;
    const target = event.key === "ArrowRight" || event.key === "ArrowDown" ? (index === last ? 0 : index + 1) : event.key === "ArrowLeft" || event.key === "ArrowUp" ? (index === 0 ? last : index - 1) : event.key === "Home" ? 0 : event.key === "End" ? last : undefined;
    if (target === undefined) return;
    event.preventDefault();
    const next = tabs[target];
    if (!next) return;
    setFocusId(next.id);
    refs.current.get(next.id)?.focus();
  };
  return (
    <div className="session-tabs" role="tablist" aria-label={t("Sessions")}>
      {tabs.map((session, index) => {
        const waiting = counts.get(session.id) ?? 0;
        const selected = session.id === activeSessionId;
        const title = session.title || t("Untitled session");
        const status = sessionStatusLabel(session.status);
        const count = waiting === 0 ? null : waiting === 1 ? t("1 card") : t("{0} cards", waiting);
        return (
          <button
            key={session.id}
            type="button"
            role="tab"
            id={`session-tab-${session.id}`}
            className={`session-tab status-${session.status}`}
            // The parts are stacked visually; the name keeps them apart for screen readers.
            aria-label={count === null ? t("{0}, {1}", title, status) : t("{0}, {1}, {2}", title, status, count)}
            aria-selected={selected}
            aria-controls={selected ? panelId : undefined}
            tabIndex={session.id === stop ? 0 : -1}
            ref={(node) => {
              if (node) refs.current.set(session.id, node);
              else refs.current.delete(session.id);
            }}
            onKeyDown={(event) => move(event, index)}
            onFocus={() => setFocusId(session.id)}
            onClick={() => {
              if (!selected) onSelect(session.id);
            }}
          >
            <span className="session-tab-title">{title}</span>
            <span className="session-tab-status">{status}</span>
            {count === null ? null : <span className="session-tab-count">{count}</span>}
          </button>
        );
      })}
    </div>
  );
}
