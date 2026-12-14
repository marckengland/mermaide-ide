// The chat surface: the header (session, its cost, and its controls: new, rename, pin,
// search, export, mode), the session tabs, the message list, the attention cards of every
// session, the composer, and the live region that reads each finished paragraph of a streaming
// reply and each new card. Props only, so tests and the accessibility harness
// render it with any state.
import type { AnswerAttentionRequest, Attention, ChatMessage, ChatReferenceChip, ChatSelection, ChatSnapshot, CoreState, CommandDefinition, CommandOutput, ReferenceKind, SessionId, SessionSearchHit, TurnState } from "@mermaide/protocol";
import { useMemo, useState } from "react";
import type { CostEntry } from "../shared/cost-store.ts";
import { ReceiptCard, TaskCost } from "../shared/CostViews.tsx";
import { Button, Option, Select } from "../shared/controls.tsx";
import { valueOf } from "../shared/events.ts";
import { t } from "../shared/l10n.ts";
import { AttentionTray } from "./AttentionCards.tsx";
import { Composer, type Draft, type PickerOptions, type SendReport } from "./Composer.tsx";
import { Message, MessageActionsContext, type MessageActions } from "./Message.tsx";
import { MessageList } from "./MessageList.tsx";
import { SessionSearch } from "./SessionSearch.tsx";
import { SessionTabs } from "./SessionTabs.tsx";
import { ContextGauge } from "./ContextGauge.tsx";
import { GoalStatus } from "./GoalStatus.tsx";
import type { GoalEntry } from "./goal.ts";
import { CommandOutputView } from "./CommandOutput.tsx";
import type { SessionContext } from "./context.ts";

const PANEL_ID = "chat-panel";

export interface Announcement {
  readonly id: number;
  readonly text: string;
}

export interface ChatViewProps {
  readonly chat: ChatSnapshot;
  readonly composerRevision?: number;
  readonly synced: boolean;
  readonly core: CoreState | undefined;
  /** Where this view is: the sidebar offers to open the chat as an editor tab. */
  readonly surface: "sidebar" | "editor";
  readonly announcements: readonly Announcement[];
  readonly cost: CostEntry | undefined;
  readonly context?: SessionContext | undefined;
  readonly goal?: GoalEntry | undefined;
  readonly onStopGoal?: (() => Promise<string | null>) | undefined;
  readonly taskCost?: { readonly entry: CostEntry | undefined; readonly title: string; readonly complete: boolean } | undefined;
  readonly options: PickerOptions | undefined;
  readonly commands?: readonly CommandDefinition[] | undefined;
  readonly commandsLoading?: boolean | undefined;
  readonly commandsError?: string | undefined;
  readonly commandOutput?: CommandOutput | undefined;
  readonly onCloseCommandOutput?: (() => void) | undefined;
  readonly onOpenInCli?: (() => void) | undefined;
  readonly onSelect: (session: SessionId) => void;
  readonly onOpenInEditor: () => void;
  readonly onNewSession: () => void;
  /** Send the composer's draft; resolves to what to tell the user. */
  readonly onSend: (draft: Draft) => Promise<SendReport>;
  /** Why the last pick, pin, or export failed, shown until the next one; undefined when it didn't. */
  readonly problem?: string | undefined;
  readonly onPick: (kind: ReferenceKind) => Promise<ChatReferenceChip | null>;
  /** References sent from the editor, for the composer (R35.1). */
  readonly incoming?: readonly ChatReferenceChip[] | undefined;
  readonly onIncomingTaken?: () => void;
  /** Change the agent, model, or effort: of the session shown, or of new sessions when none is. */
  readonly onChoose: (patch: Partial<ChatSelection>) => void;
  /** Rename the session shown; resolves to an error to show, or null. */
  readonly onRename: (title: string) => Promise<string | null>;
  readonly onPin: (pinned: boolean) => void;
  readonly onExport: () => void;
  readonly onSearch: (query: string) => Promise<readonly SessionSearchHit[] | string>;
  /** Answer an attention card of any session; resolves to a problem to show, or null (R2.12). */
  readonly onAnswer: (card: Attention, answer: AnswerAttentionRequest) => Promise<string | null>;
  /** "Restore to here" on a prompt, and its undo (R11.2). */
  readonly onRestore: (turnId: string) => void;
  readonly onUndoRestore: () => void;
  /** Open the Changes view. */
  readonly onShowChanges: () => void;
}

const renderMessage = (message: ChatMessage, labelId: string) => <Message message={message} labelId={labelId} />;

/** States in which a turn is still going, so a new message can steer it. */
const RUNNING: ReadonlySet<TurnState> = new Set(["queued", "preparing", "calling_model", "running_tools", "awaiting_user"]);

function coreNotice(core: CoreState | undefined): string | undefined {
  if (!core || core.kind === "healthy") return undefined;
  switch (core.kind) {
    case "starting":
      return t("The Agent Core is starting…");
    case "restarting":
      return t("The Agent Core stopped ({0}) and is restarting.", core.reason);
    case "failed":
      return t("The Agent Core isn't running: {0}", core.reason);
    case "stopped":
      return t("The Agent Core is stopped.");
    default: {
      const _exhaustive: never = core;
      return _exhaustive;
    }
  }
}

function RenameForm({ title, onRename, onDone }: { readonly title: string; readonly onRename: (title: string) => Promise<string | null>; readonly onDone: () => void }) {
  const [value, setValue] = useState(title);
  const [error, setError] = useState<string>();
  return (
    <form
      className="rename-form"
      onSubmit={(event) => {
        event.preventDefault();
        const next = value.trim();
        if (!next || next === title) {
          onDone();
          return;
        }
        void onRename(next).then((failed) => (failed ? setError(failed) : onDone()));
      }}
    >
      <label>
        <span className="visually-hidden">{t("Session title")}</span>
        <input
          className="text-input"
          value={value}
          maxLength={200}
          // The form opens on request, so its field takes focus.
          ref={(node) => node?.focus()}
          onChange={(event) => setValue(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Escape") {
              event.preventDefault();
              onDone();
            }
          }}
        />
      </label>
      <button type="submit" className="tool-button">
        {t("Save")}
      </button>
      <button type="button" className="tool-button" onClick={onDone}>
        {t("Cancel")}
      </button>
      {error ? (
        <p className="notice" role="alert">
          {error}
        </p>
      ) : null}
    </form>
  );
}

export function ChatView(props: ChatViewProps) {
  const { chat, synced, core, surface, announcements, cost } = props;
  const [renaming, setRenaming] = useState(false);
  const [searching, setSearching] = useState(false);
  const active = chat.sessions.find((session) => session.id === chat.activeSessionId);
  const notice = coreNotice(core);
  const running = active !== undefined && chat.messages.some((message) => message.role === "assistant" && message.state !== null && RUNNING.has(message.state));
  const selection: ChatSelection = active ? { agent: active.agent, model: active.model, effort: active.effort, mode: active.mode } : chat.defaults;
  const idle = active !== undefined && !running && active.status !== "awaiting_review" && active.status !== "awaiting_user";
  const actions = useMemo<MessageActions>(
    () => ({ resend: (text) => void props.onSend({ text, references: [], images: [], mode: "queue" }), restore: idle ? props.onRestore : undefined }),
    [props.onSend, props.onRestore, idle],
  );
  const revert = active?.revert ?? null;
  const title = active ? active.title || t("Untitled session") : t("New session");
  return (
    <div className="chat">
      <header className="chat-top">
        <div className="chat-header">
          <h1 className={chat.sessions.length > 0 ? "visually-hidden" : "chat-title"}>{t("Chat")}</h1>
          {chat.sessions.length > 0 ? (
            <label className="session-picker">
              <span className="visually-hidden">{t("Session")}</span>
              <Select
                label={t("Session")}
                value={chat.activeSessionId ?? ""}
                onChange={(event) => {
                  const picked = chat.sessions.find((session) => session.id === valueOf(event));
                  if (picked) props.onSelect(picked.id);
                }}
              >
                {active ? null : <Option value="">{t("New session")}</Option>}
                {chat.sessions.map((session) => (
                  <Option key={session.id} value={session.id}>
                    {session.pinned ? t("{0} (pinned)", session.title || t("Untitled session")) : session.title || t("Untitled session")}
                  </Option>
                ))}
              </Select>
            </label>
          ) : null}
          {active && props.taskCost ? <TaskCost entry={props.taskCost.entry} label={t("Task")} /> : null}
          {active ? <TaskCost entry={cost} label={t("Session")} /> : null}
          {active ? <ContextGauge entry={props.context ?? { kind: "loading" }} /> : null}
          {surface === "sidebar" ? (
            <Button secondary onClick={props.onOpenInEditor}>
              {t("Open in Editor")}
            </Button>
          ) : null}
        </div>
        <div className="session-tools">
          <button type="button" className="tool-button" onClick={props.onNewSession} disabled={!active && chat.messages.length === 0}>
            {t("New session")}
          </button>
          {active ? (
            <>
              <button type="button" className="tool-button" aria-expanded={renaming} onClick={() => setRenaming(!renaming)}>
                {t("Rename")}
              </button>
              <button type="button" className="tool-button" aria-pressed={active.pinned} onClick={() => props.onPin(!active.pinned)}>
                {t("Pin")}
              </button>
              {props.onOpenInCli ? <button type="button" className="tool-button" disabled={core?.kind !== "healthy"} onClick={props.onOpenInCli}>{t("Open in CLI")}</button> : null}
              <button type="button" className="tool-button" onClick={props.onExport}>
                {t("Export…")}
              </button>
            </>
          ) : null}
          {chat.sessions.length > 0 ? (
            <button type="button" className="tool-button" aria-expanded={searching} onClick={() => setSearching(!searching)}>
              {t("Search")}
            </button>
          ) : null}
          <label className="session-mode">
            <span className="visually-hidden">{t("Mode")}</span>
            <Select
              label={t("Mode")}
              value={selection.mode}
              onChange={(event) => {
                const mode = valueOf(event);
                if ((mode === "autopilot" || mode === "supervised") && mode !== selection.mode) props.onChoose({ mode });
              }}
            >
              <Option value="autopilot">
                {t("Autopilot")}
              </Option>
              <Option value="supervised">
                {t("Supervised")}
              </Option>
            </Select>
          </label>
        </div>
        <SessionTabs sessions={chat.sessions} activeSessionId={chat.activeSessionId} attention={chat.attention} panelId={PANEL_ID} onSelect={props.onSelect} />
        {props.problem ? (
        <p className="notice chat-notice" role="alert">
          {props.problem}
        </p>
      ) : null}
      {renaming && active ? <RenameForm key={active.id} title={active.title} onRename={props.onRename} onDone={() => setRenaming(false)} /> : null}
        {searching ? (
          <SessionSearch
            onSearch={props.onSearch}
            onOpen={(session) => {
              setSearching(false);
              props.onSelect(session);
            }}
            onClose={() => setSearching(false)}
          />
        ) : null}
      </header>
      <main className="chat-body" id={PANEL_ID}>
        {props.goal ? <GoalStatus key={chat.activeSessionId ?? "none"} entry={props.goal} onStop={props.onStopGoal ?? (async () => null)} /> : null}
        {props.commandOutput ? <CommandOutputView output={props.commandOutput} onClose={props.onCloseCommandOutput ?? (() => {})} /> : null}
        {notice ? (
          <p className="notice chat-notice" role="status">
            {notice}
          </p>
        ) : null}
        {!synced ? (
          <p className="hint empty" role="status">
            {t("Connecting…")}
          </p>
        ) : chat.messages.length === 0 ? (
          <p className="hint empty">{chat.loading ? t("Loading the session…") : active ? t("No messages in this session yet.") : chat.sessions.length === 0 ? t("No sessions yet. Write a message below to start one.") : t("Start a new session: write a message below.")}</p>
        ) : (
          <MessageActionsContext.Provider value={actions}>
            <MessageList messages={chat.messages} label={t("Messages in {0}", title)} busy={chat.loading} renderMessage={renderMessage} />
          </MessageActionsContext.Provider>
        )}
        {props.taskCost?.complete && props.taskCost.entry?.kind === "ready" && props.taskCost.entry.receipt ? <ReceiptCard receipt={props.taskCost.entry.receipt} title={props.taskCost.title} /> : null}
        {revert ? (
          <div className="restore-banner" role="status">
            <p>
              {revert.files.length === 0
                ? t("Restored to before a message. It and the replies after it are hidden until you send a new message.")
                : revert.files.length === 1
                  ? t("Restored to before a message: 1 file was put back. It and the replies after it are hidden until you send a new message.")
                  : t("Restored to before a message: {0} files were put back. It and the replies after it are hidden until you send a new message.", revert.files.length)}
            </p>
            <p className="restore-actions">
              <button type="button" className="tool-button" onClick={props.onUndoRestore}>
                {t("Undo restore")}
              </button>
              <button type="button" className="tool-button" onClick={props.onShowChanges}>
                {t("Show changes")}
              </button>
            </p>
          </div>
        ) : null}
        {/* Screen readers hear each finished paragraph of a streaming reply once, not every token. */}
        <div className="visually-hidden" aria-live="polite" aria-relevant="additions" data-testid="chat-live">
          {announcements.map((announcement) => (
            <p key={announcement.id}>{announcement.text}</p>
          ))}
        </div>
      </main>
      <AttentionTray attention={chat.attention} sessions={chat.sessions} activeSessionId={chat.activeSessionId} onAnswer={props.onAnswer} onOpen={props.onSelect} />
      {/* One composer per session, so a draft's attachments can't follow the user to another session. */}
      <Composer key={props.composerRevision ?? chat.activeSessionId ?? "new"} running={running} disabled={!synced || core?.kind !== "healthy"} selection={selection} options={props.options} commands={props.commands} commandsLoading={props.commandsLoading} commandsError={props.commandsError} onSend={props.onSend} onPick={props.onPick} onSelect={props.onChoose} incoming={props.incoming} onIncomingTaken={props.onIncomingTaken} />
    </div>
  );
}
