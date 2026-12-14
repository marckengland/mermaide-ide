import { Sources } from "./Sources.tsx";
// One chat message: the prompt as the user wrote it, or the reply as it streams, with the tool
// calls and recovery notices in the order they happened.
import type { ChatMessage, ChatPart, SteerStatus, ToolCallStatus, TurnState, TurnStop } from "@mermaide/protocol";
import { createContext, memo, useContext } from "react";
import { formatBytes } from "../shared/format.ts";
import { t } from "../shared/l10n.ts";
import { RoutingDetails } from "./RoutingDetails.tsx";
import { DecisionStrip } from "../decisions/DecisionStrip.tsx";
import { ChatDecisionsContext } from "../decisions/chat.ts";
import { Markdown } from "./Markdown.tsx";

/**
 * What a message can ask the chat to do: send a steering message that never arrived again, as a
 * new turn, and "Restore to here" on a prompt (R11.2) while nothing runs in the session.
 */
export interface MessageActions {
  readonly resend: (text: string) => void;
  readonly restore?: ((turnId: string) => void) | undefined;
}
export const MessageActionsContext = createContext<MessageActions | undefined>(undefined);

function steerStatusLabel(status: SteerStatus): string {
  switch (status) {
    case "pending":
      return t("Waiting for the next tool call to finish");
    case "injected":
      return t("Delivered");
    case "dropped":
      return t("Not delivered: the turn ended first");
    default: {
      const _exhaustive: never = status;
      return _exhaustive;
    }
  }
}

function Steer({ part }: { readonly part: Extract<ChatPart, { type: "steer" }> }) {
  const actions = useContext(MessageActionsContext);
  return (
    <div className={`steer ${part.status}`}>
      <p className="steer-label">{t("You, while it worked")}</p>
      <p className="prompt">{part.text}</p>
      <p className="steer-status">
        {steerStatusLabel(part.status)}
        {part.status === "dropped" && actions ? (
          <>
            {" "}
            <button type="button" className="link-button" onClick={() => actions.resend(part.text)}>
              {t("Send as a new turn")}
            </button>
          </>
        ) : null}
      </p>
    </div>
  );
}

const TERMINAL: ReadonlySet<TurnState> = new Set(["completed", "failed", "interrupted"]);

/** Whether a reply may still change. */
export const isStreaming = (message: Pick<ChatMessage, "role" | "state">): boolean => message.role === "assistant" && message.state !== null && !TERMINAL.has(message.state);

export function turnStateLabel(state: TurnState): string {
  switch (state) {
    case "queued":
      return t("Queued");
    case "preparing":
      return t("Preparing");
    case "calling_model":
      return t("Writing");
    case "running_tools":
      return t("Running tools");
    case "awaiting_user":
      return t("Waiting for you");
    case "awaiting_review":
      return t("Waiting for review");
    case "completed":
      return t("Done");
    case "failed":
      return t("Failed");
    case "interrupted":
      return t("Interrupted");
    default: {
      const _exhaustive: never = state;
      return _exhaustive;
    }
  }
}

function toolStatusLabel(status: ToolCallStatus): string {
  switch (status) {
    case "pending":
      return t("pending");
    case "awaiting_approval":
      return t("waiting for approval");
    case "awaiting_answer":
      return t("waiting for your answer");
    case "approved":
      return t("approved");
    case "denied":
      return t("denied");
    case "running":
      return t("running");
    case "completed":
      return t("done");
    case "failed":
      return t("failed");
    case "aborted":
      return t("stopped");
    case "interrupted":
      return t("interrupted");
    default: {
      const _exhaustive: never = status;
      return _exhaustive;
    }
  }
}

/** The card's title: which loop guard stopped the turn (R2.7). Built here, so it's translated. */
export function stopTitle(stop: TurnStop): string {
  switch (stop.guard) {
    case "read_only_churn":
      return t("Stopped: {0} read-only calls without progress.", stop.readOnlyStreak ?? 0);
    case "tool_cycle":
      return stop.tool ? t("Stopped: the agent kept repeating the same tool calls ({0}).", stop.tool) : t("Stopped: the agent kept repeating the same tool calls.");
    case "repeated_text":
      return t("Stopped: the agent kept repeating the same text.");
    case "model_check":
      return t("Stopped: a loop check found the agent going in circles.");
    default: {
      const _exhaustive: never = stop.guard;
      return _exhaustive;
    }
  }
}

/** The summary card of a turn a loop guard stopped: why, and what the agent did before. */
function StopCard({ stop }: { readonly stop: TurnStop }) {
  const { summary } = stop;
  const more = summary.editedFileCount - summary.editedFiles.length;
  return (
    <div className="turn-stop" role="group" aria-label={t("Why the turn stopped")}>
      <p className="turn-stop-title">{stopTitle(stop)}</p>
      <p>{t("Mermaide warned the agent once, then stopped the turn.")}</p>
      {stop.guard === "model_check" && stop.detail ? <p className="turn-stop-detail">{t("The check said: {0}", stop.detail)}</p> : null}
      <p className="turn-stop-subtitle">{t("Before it stopped, the agent made:")}</p>
      <ul className="turn-stop-summary">
        <li>{summary.modelCalls === 1 ? t("1 model call") : t("{0} model calls", summary.modelCalls)}</li>
        <li>{summary.toolCalls === 1 ? t("1 tool call ({0} read-only)", summary.readOnlyCalls) : t("{0} tool calls ({1} read-only)", summary.toolCalls, summary.readOnlyCalls)}</li>
        {summary.tools.length > 0 ? <li>{t("Most used: {0}", summary.tools.map((entry) => `${entry.name} (${entry.calls})`).join(", "))}</li> : null}
        <li>
          {summary.editedFileCount === 0 ? t("No file changes") : summary.editedFileCount === 1 ? t("1 file change:") : t("{0} file changes:", summary.editedFileCount)}
          {summary.editedFiles.length > 0 ? (
            <ul>
              {summary.editedFiles.map((file) => (
                <li key={file}>
                  <code>{file}</code>
                </li>
              ))}
              {more > 0 ? <li>{t("and {0} more", more)}</li> : null}
            </ul>
          ) : null}
        </li>
      </ul>
      <p className="hint">{t("Send a message to continue, ideally with a new direction.")}</p>
    </div>
  );
}

function Part({ part, message, last, streaming }: { readonly part: ChatPart; readonly message: ChatMessage; readonly last: boolean; readonly streaming: boolean }) {
  switch (part.type) {
    case "text":
      return message.role === "user" ? <p className="prompt">{part.text}</p> : <Markdown id={message.id} text={part.text} streaming={streaming && last} />;
    case "tool":
      return (
        <p className={`tool-call ${part.status}`}>
          <span className="codicon-like" aria-hidden="true">
            ⚙
          </span>{" "}
          {t("Tool {0}: {1}", part.name, toolStatusLabel(part.status))}
        </p>
      );
    case "sources":
      return <Sources sources={part.sources} />;
    case "notice":
      return <p className="turn-notice">{part.message}</p>;
    case "reasoning":
      // Collapsed by default (design: "Reasoning parts render collapsed by default").
      return (
        <details className="reasoning">
          <summary>{streaming && last ? t("Thinking…") : t("Thinking")}</summary>
          <p className="reasoning-text">{part.text}</p>
        </details>
      );
    case "steer":
      return <Steer part={part} />;
    case "reference":
      return (
        <p className="attachment">
          <span className="chip" title={part.source}>
            {part.label}
          </span>
        </p>
      );
    case "image":
      return (
        <p className="attachment">
          <span className="chip">{t("Image {0} ({1})", part.name, formatBytes(part.bytes))}</span>
        </p>
      );
    default: {
      const _exhaustive: never = part;
      return _exhaustive;
    }
  }
}

/** "Restore to here": the files and the conversation go back to before this prompt, and it can be undone. */
function RestoreButton({ turnId }: { readonly turnId: string }) {
  const actions = useContext(MessageActionsContext);
  if (!actions?.restore) return null;
  const restore = actions.restore;
  return (
    <p className="message-actions">
      <button type="button" className="link-button" title={t("Put the files back as they were before this message, and hide it and the replies after it. You can undo this.")} onClick={() => restore(turnId)}>
        {t("Restore to here")}
      </button>
    </p>
  );
}

export const Message = memo(function Message({ message, labelId }: { readonly message: ChatMessage; readonly labelId: string }) {
  const streaming = isStreaming(message);
  const decisions = useContext(ChatDecisionsContext);
  const displayParts = message.parts.filter(part => part.type !== "sources");
  const author = message.role === "user" ? t("You") : t("Mermaide");
  return (
    <>
      <header className="message-header">
        <span id={labelId} className="author">
          {author}
        </span>
        {message.state && message.state !== "completed" ? <span className={`turn-state ${message.state}`}>{turnStateLabel(message.state)}</span> : null}
      </header>
      {displayParts.map((part, index) => (
        <Part key={index} part={part} message={message} last={index === displayParts.length - 1} streaming={streaming} />
      ))}
      {message.role === "user" && message.parts.length === 0 ? <p className="hint">{t("Loading the prompt…")}</p> : null}
      {message.role === "user" && message.parts.length > 0 ? <RestoreButton turnId={message.turnId} /> : null}
      {message.role === "assistant" && message.parts.length === 0 && !streaming && !message.error ? <p className="hint">{t("This reply's text isn't available in this window.")}</p> : null}
      {message.role === "assistant" && message.routing ? <RoutingDetails decisions={message.routing} /> : null}
      {decisions ? <DecisionStrip host={decisions.host} sessionId={decisions.sessionId} turnId={message.turnId} messageId={`${message.turnId}:${message.ordinal}`} records={decisions.records} /> : null}
      {message.role === "assistant" ? <Sources sources={message.parts.flatMap(part => part.type === "sources" ? part.sources : [])} /> : null}
      {message.stop ? <StopCard stop={message.stop} /> : message.error ? <p className="turn-error">{message.error}</p> : null}
    </>
  );
});
