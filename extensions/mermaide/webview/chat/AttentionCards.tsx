// Attention cards (R2.12): the agent's questions, permission asks, Supervised reviews, budget
// pauses, hook asks, failed spec tasks, and Bug Fix runs that didn't hold up, of every session, so the user can answer one without opening its
// session. Answering one here answers it everywhere: the host sends it to the Core, which
// resolves it once and tells every view. Cards of the session shown come first.
import type { AnswerAttentionRequest, Attention, ChatSessionSummary, PermissionRuleKind, SessionId } from "@mermaide/protocol";
import { useEffect, useRef, useState } from "react";
import { t } from "../shared/l10n.ts";

/** Longest tool-argument preview on a permission card. */
const ARGS_PREVIEW = 600;
/** Files listed on a review card before "and N more". */
const FILES_SHOWN = 8;

export function attentionHeading(card: Attention): string {
  switch (card.kind) {
    case "question":
      return t("The agent asks");
    case "permission":
      return t("Permission needed");
    case "review":
      return t("Review the changes");
    case "budget":
      return t("Budget limit reached");
    case "hook":
      return t("A hook asks");
    case "task":
      return card.detail.outcome === "failed" ? t("A spec task failed") : t("A spec task couldn't be verified");
    case "bugfix":
      return card.detail.stage === "reproduce" ? t("The bug wasn't reproduced") : card.detail.outcome === "failed" ? t("The bug fix didn't pass") : t("The bug fix couldn't be verified");
    default: {
      const _exhaustive: never = card;
      return _exhaustive;
    }
  }
}

/** The button text: our own translated label for fixed options, the agent's words for a question's. */
export function optionLabel(card: Attention, id: string): string {
  if (card.kind !== "question") {
    switch (id) {
      case "allow":
        return t("Allow");
      case "deny":
        return t("Deny");
      case "always_workspace":
        return t("Always allow in this workspace");
      case "always_user":
        return t("Always allow everywhere");
      case "approve":
        return t("Approve changes");
      case "reject":
        return t("Reject changes");
      case "raise":
        return t("Raise the limit");
      case "allow_once":
        return t("Allow this call");
      case "cheaper":
        return t("Switch to a cheaper role");
      case "stop":
        return t("Stop");
      case "retry":
        return card.kind === "bugfix" ? t("Run it again") : t("Run the task again");
      case "dismiss":
        return t("Leave it failed");
      default:
        break;
    }
  }
  return card.options.find((option) => option.id === id)?.label ?? id;
}

const usd = (value: number | null): string => value === null ? t("Unknown") : `$${value.toFixed(2)}`;

/** A permission rule's kind, as the card names it. */
export function ruleKindLabel(kind: PermissionRuleKind): string {
  switch (kind) {
    case "read":
      return t("read");
    case "write":
      return t("write");
    case "shell":
      return t("shell");
    case "network":
      return t("network");
    case "mcp":
      return t("MCP tool");
    case "external_directory":
      return t("outside folder");
    default: {
      const _exhaustive: never = kind;
      return _exhaustive;
    }
  }
}

function argsPreview(args: unknown): string {
  let text: string;
  try {
    text = JSON.stringify(args, null, 2) ?? "";
  } catch {
    text = String(args);
  }
  return text.length > ARGS_PREVIEW ? `${text.slice(0, ARGS_PREVIEW - 1)}…` : text;
}

/** What the card says, in one line, for the live region. */
export function attentionText(card: Attention): string {
  switch (card.kind) {
    case "question":
      return card.detail.question;
    case "permission":
      // An ask outside a tool call is the spec task verifier's (task 5.5), not the agent's.
      return card.detail.toolCallId === null ? t("The task verifier wants to run {0}.", card.detail.toolName) : t("The agent wants to run {0}.", card.detail.toolName);
    case "review":
      return card.detail.files.length === 1 ? t("The agent changed 1 file.") : t("The agent changed {0} files.", card.detail.files.length);
    case "budget":
      return card.detail.projectedUsd === null ? t("This call has an unknown cost and needs a budget decision.") : t("This would bring spending to {0}, over the {1} limit.", usd(card.detail.projectedUsd), usd(card.detail.limitUsd));
    case "hook":
      return t("The {0} hook asks before {1}.", card.detail.hook, card.detail.toolName ?? card.detail.event);
    case "task":
      return card.detail.outcome === "failed"
        ? t("Task {0} ({1}) failed verification after {2} attempts.", card.detail.task, card.detail.title, card.detail.attempts)
        : t("Task {0} ({1}) couldn't be verified.", card.detail.task, card.detail.title);
    case "bugfix":
      if (card.detail.stage === "reproduce") {
        return card.detail.outcome === "failed" ? t("No reproduction of {0} failed on the unfixed code after {1} attempts.", card.detail.spec, card.detail.attempts) : t("The reproduction of {0} couldn't run.", card.detail.spec);
      }
      return card.detail.outcome === "failed" ? t("The fix of {0} didn't pass the reproduction and the suite after {1} attempts.", card.detail.spec, card.detail.attempts) : t("The fix of {0} couldn't be verified.", card.detail.spec);
    default: {
      const _exhaustive: never = card;
      return _exhaustive;
    }
  }
}

function CardBody({ card }: { readonly card: Attention }) {
  switch (card.kind) {
    case "question":
      return <p className="attention-question">{card.detail.question}</p>;
    case "permission": {
      const rules = card.detail.rules ?? [];
      return (
        <>
          <p>{attentionText(card)}</p>
          {card.detail.purpose ? <p className="attention-purpose">{card.detail.purpose}</p> : null}
          {card.detail.reason ? <p className="hint">{card.detail.reason}</p> : null}
          <pre className="attention-args" tabIndex={0} aria-label={t("Arguments of {0}", card.detail.toolName)}>
            {argsPreview(card.detail.args)}
          </pre>
          {rules.length > 0 ? (
            <>
              <p className="hint" id={`attention-rules-${card.id}`}>
                {rules.length === 1 ? t("Always allow saves this rule to permissions.yaml:") : t("Always allow saves these rules to permissions.yaml:")}
              </p>
              <ul className="attention-rules" aria-labelledby={`attention-rules-${card.id}`}>
                {rules.map((rule) => (
                  <li key={`${rule.kind} ${rule.pattern}`}>
                    <code>{t("{0}: {1}", ruleKindLabel(rule.kind), rule.pattern)}</code>
                  </li>
                ))}
              </ul>
            </>
          ) : null}
        </>
      );
    }
    case "review": {
      const { files } = card.detail;
      return (
        <>
          <p>{attentionText(card)}</p>
          <ul className="attention-files">
            {files.slice(0, FILES_SHOWN).map((file) => (
              <li key={file}>{file}</li>
            ))}
            {files.length > FILES_SHOWN ? <li>{t("and {0} more", files.length - FILES_SHOWN)}</li> : null}
          </ul>
          {card.options.some((option) => option.id === "reject") ? null : <p className="hint">{t("Rejecting needs checkpoints, which aren't available yet. Sending your next message also approves these changes.")}</p>}
        </>
      );
    }
    case "budget":
      return <>
        {card.detail.limits ? <>
          <p>{t("Allow this call applies to all limits below. Raising changes only {0}.", card.detail.budgetId)}</p>
          <ul aria-label={t("Limits reviewed for this call")}>
            {card.detail.limits.map(limit => <li key={limit.id}>
              <p>{t("{0}: {1}. Target: {2}. Revision {3}. Period: {4} ({5}).", limit.scope, limit.id, limit.scopeRef ?? t("All workspaces"), limit.revision, limit.period, limit.timezone)}</p>
              <p>{t("Limit {0}; spent {1}; reserved {2}; unresolved calls {3}.", usd(limit.limitUsd), usd(limit.spentUsd), usd(limit.reservedUsd), limit.unresolvedCalls)}</p>
            </li>)}
          </ul>
        </> : null}
        <p>{t("Spent {0} of {1}. This call would bring it to {2}.", usd(card.detail.spentUsd), usd(card.detail.limitUsd), usd(card.detail.projectedUsd))}</p>
        {card.detail.reservedUsd !== undefined ? <p>{t("Reserved for other calls: {0}", usd(card.detail.reservedUsd))}</p> : null}
        {card.detail.reservationUsd !== undefined ? <p>{t("Safety reservation for this call: {0}", usd(card.detail.reservationUsd))}</p> : null}
        {card.detail.unresolvedCalls ? <p>{t("Calls with unresolved charges: {0}", card.detail.unresolvedCalls)}</p> : null}
        {card.detail.reason ? <p className="hint">{card.detail.reason}</p> : null}
      </>;
    case "hook":
      return (
        <>
          <p>{attentionText(card)}</p>
          {card.detail.reason ? <p className="hint">{card.detail.reason}</p> : null}
        </>
      );
    case "task":
      return (
        <>
          <p>{attentionText(card)}</p>
          {card.detail.failedChecks.length > 0 ? <p>{t("Failed checks: {0}", card.detail.failedChecks.join(", "))}</p> : null}
          <pre className="attention-args" tabIndex={0} aria-label={t("Why task {0} stopped", card.detail.task)}>
            {card.detail.reason}
          </pre>
        </>
      );
    case "bugfix":
      return (
        <>
          <p>{attentionText(card)}</p>
          {card.detail.failedChecks.length > 0 ? <p>{t("Failed checks: {0}", card.detail.failedChecks.join(", "))}</p> : null}
          <pre className="attention-args" tabIndex={0} aria-label={t("Why the Bug Fix of {0} stopped", card.detail.spec)}>
            {card.detail.reason}
          </pre>
        </>
      );
    default: {
      const _exhaustive: never = card;
      return _exhaustive;
    }
  }
}

export interface AttentionCardProps {
  readonly card: Attention;
  /** The card's session title when it isn't the session shown, so the card says where it's from. */
  readonly elsewhere: string | undefined;
  /** Send the answer; resolves to a problem to show, or null once it's answered. */
  readonly onAnswer: (card: Attention, answer: AnswerAttentionRequest) => Promise<string | null>;
  readonly onOpen: (session: SessionId) => void;
}

export function AttentionCard({ card, elsewhere, onAnswer, onOpen }: AttentionCardProps) {
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [text, setText] = useState("");
  const headingId = `attention-${card.id}`;
  const send = (answer: AnswerAttentionRequest) => {
    setBusy(true);
    setProblem(null);
    void onAnswer(card, answer).then((failed) => {
      setBusy(false);
      setProblem(failed);
    });
  };
  return (
    <article className={`attention-card ${card.kind}`} aria-labelledby={headingId}>
      <h3 id={headingId} className="attention-heading">
        {attentionHeading(card)}
      </h3>
      {elsewhere !== undefined ? (
        <p className="attention-session">
          {t("In {0}", elsewhere || t("Untitled session"))}{" "}
          <button type="button" className="link-button" onClick={() => onOpen(card.sessionId)}>
            {t("Open session")}
          </button>
        </p>
      ) : null}
      <CardBody card={card} />
      {card.kind === "budget" && card.allowText ? <label className="attention-answer">
        <span>{t("New limit (USD)")}</span>
        <input className="text-input" inputMode="decimal" value={text} maxLength={20} disabled={busy} onChange={event => setText(event.target.value)} />
      </label> : null}
      {card.options.length > 0 ? (
        <div className="attention-options" role="group" aria-label={t("Answers")}>
          {card.options.map((option, index) => (
            <button key={option.id} type="button" className={index === 0 ? "attention-option primary" : "attention-option"} disabled={busy} onClick={() => send({ optionId: option.id, ...(card.kind === "budget" && card.allowText && option.id === "raise" ? { text: text.trim() } : {}) })}>
              <span>{optionLabel(card, option.id)}</span>
              {card.kind === "question" && option.description ? <span className="option-description">{option.description}</span> : null}
            </button>
          ))}
        </div>
      ) : null}
      {card.allowText && card.kind !== "budget" ? (
        <form
          className="attention-answer"
          onSubmit={(event) => {
            event.preventDefault();
            const answer = text.trim();
            if (answer) send({ text: answer });
          }}
        >
          <label>
            <span className="visually-hidden">{t("Your answer")}</span>
            <input className="text-input" value={text} maxLength={10_000} placeholder={t("Type an answer")} disabled={busy} onChange={(event) => setText(event.target.value)} />
          </label>
          <button type="submit" className="tool-button" disabled={busy || text.trim() === ""}>
            {t("Send answer")}
          </button>
        </form>
      ) : null}
      {problem ? (
        <p className="notice" role="alert">
          {problem}
        </p>
      ) : null}
    </article>
  );
}

export interface AttentionTrayProps {
  readonly attention: readonly Attention[];
  readonly sessions: readonly ChatSessionSummary[];
  readonly activeSessionId: SessionId | null;
  readonly onAnswer: AttentionCardProps["onAnswer"];
  readonly onOpen: (session: SessionId) => void;
}

/**
 * Every pending card, the shown session's first. When the card that had focus goes away (it was
 * answered, here or elsewhere), focus moves to the next card, or to the composer.
 */
export function AttentionTray({ attention, sessions, activeSessionId, onAnswer, onOpen }: AttentionTrayProps) {
  const cards = [...attention.filter((card) => card.sessionId === activeSessionId), ...attention.filter((card) => card.sessionId !== activeSessionId)];
  const list = useRef<HTMLUListElement>(null);
  const hadFocus = useRef(false);
  const ids = cards.map((card) => card.id).join(",");
  useEffect(() => {
    if (!hadFocus.current) return;
    const active = document.activeElement;
    if (active && active !== document.body && document.contains(active)) return;
    hadFocus.current = false;
    const next = list.current?.querySelector<HTMLElement>("button:not(:disabled), input");
    (next ?? document.querySelector<HTMLElement>(".composer-input"))?.focus();
  }, [ids]);
  if (cards.length === 0) return null;
  const titles = new Map(sessions.map((session) => [session.id, session.title]));
  return (
    <section
      className="attention-tray"
      aria-labelledby="attention-tray-heading"
      onFocus={() => {
        hadFocus.current = true;
      }}
      onBlur={(event) => {
        // Focus that moves elsewhere on purpose isn't lost; focus that falls to the body is.
        if (event.relatedTarget !== null) hadFocus.current = false;
      }}
    >
      <h2 id="attention-tray-heading" className="attention-tray-heading">
        {cards.length === 1 ? t("Needs your attention") : t("Needs your attention ({0})", cards.length)}
      </h2>
      <ul ref={list} className="attention-list">
        {cards.map((card) => (
          <li key={card.id}>
            <AttentionCard card={card} elsewhere={card.sessionId === activeSessionId ? undefined : (titles.get(card.sessionId) ?? "")} onAnswer={onAnswer} onOpen={onOpen} />
          </li>
        ))}
      </ul>
    </section>
  );
}
