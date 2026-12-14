import {
  ApprovalId,
  ContentPart,
  HistoryMessage,
  ImagePart,
  ReasoningEffort,
  ReferencePart,
  SessionId,
  SteerId,
  SteerStatus,
  ToolCallStatus,
  ToolEffect,
  TurnId,
  TurnState,
  TurnStop,
  type ApprovalId as ApprovalIdType,
  type ImagePart as ImagePartType,
  type ReferencePart as ReferencePartType,
  type SessionId as SessionIdType,
  type SteerId as SteerIdType,
  type TurnId as TurnIdType,
  type TurnStop as TurnStopType,
} from "@mermaide/protocol";
import { z } from "zod";
import { createAttentionStore, type AttentionStore } from "./attention.ts";
import { createCheckpointStore, type CheckpointStore } from "./checkpoints.ts";
import type { Db } from "./database.ts";
import { guarded } from "./errors.ts";

export interface TurnRecord {
  readonly id: TurnIdType;
  readonly sessionId: SessionIdType;
  readonly ordinal: number;
  readonly state: TurnState;
  readonly prompt: string;
  readonly operationKey: string | null;
  /** sha256 of the request, so that reusing an operation key for a different prompt is caught. */
  readonly requestFingerprint: string;
  /** A command role default, retained before the first routing decision. */
  readonly role?: string;
  readonly step: number;
  readonly error: string | null;
  /** Why the Core stopped the turn on its own (a loop guard, R2.7); set with the transition that ends it. */
  readonly stop: TurnStopType | null;
  readonly agent: string;
  readonly model: string | null;
  readonly effort: ReasoningEffort | null;
  /** Resolved references and images, sent after the prompt text in the turn's first message. */
  readonly attachments: readonly (ReferencePartType | ImagePartType)[];
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly endedAt: string | null;
  /** The rewind that hid this turn (R11.2), or null. Hidden turns stay out of the model's history. */
  readonly revertedBy: string | null;
}

export interface SteerRecord {
  readonly id: SteerIdType;
  readonly sessionId: SessionIdType;
  readonly turnId: TurnIdType;
  readonly text: string;
  readonly status: SteerStatus;
  readonly operationKey: string | null;
  readonly step: number | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

/** A history message with where it sits in the session. */
export interface StoredMessageRecord {
  readonly turnId: TurnIdType;
  readonly ordinal: number;
  readonly message: HistoryMessage;
  readonly createdAt: string;
}

export interface ToolCallRecord {
  readonly id: string;
  readonly turnId: TurnIdType;
  readonly step: number;
  readonly position: number;
  readonly providerCallId: string;
  readonly name: string;
  readonly args: unknown;
  readonly effect: ToolEffect;
  readonly idempotencyKey: string;
  readonly status: ToolCallStatus;
  readonly output: string | null;
  readonly isError: boolean | null;
  readonly editedFiles: readonly string[];
  readonly createdAt: string;
  readonly startedAt: string | null;
  readonly endedAt: string | null;
}

export interface ApprovalRecord {
  readonly id: ApprovalIdType;
  readonly toolCallId: string;
  readonly turnId: TurnIdType;
  readonly createdAt: string;
}

export interface TransitionRecord {
  readonly seq: number;
  readonly from: TurnState | null;
  readonly to: TurnState;
  readonly reason: string | null;
  readonly at: string;
}

export interface TransitionInput {
  readonly turnId: TurnIdType;
  readonly from: TurnState;
  readonly to: TurnState;
  readonly at: string;
  readonly reason?: string;
  readonly step?: number;
  /** `null` clears the error. Omit to keep it. */
  readonly error?: string | null;
  readonly endedAt?: string | null;
  /** Why the Core stopped the turn. Omit to keep the stored one. */
  readonly stop?: TurnStopType;
}

export interface ToolCallPatch {
  readonly status: ToolCallStatus;
  readonly output?: string;
  readonly isError?: boolean;
  readonly startedAt?: string;
  readonly endedAt?: string;
  readonly editedFiles?: readonly string[];
}

/** Thrown when a transition's `from` state doesn't match the stored state (a lost compare-and-swap). */
export class TransitionConflictError extends Error {
  override readonly name = "TransitionConflictError";
}

const json = z.string().transform((text, ctx) => {
  try {
    const value: unknown = JSON.parse(text);
    return value;
  } catch {
    ctx.addIssue({ code: "custom", message: "not valid JSON" });
    return z.NEVER;
  }
});

const TurnRow = z
  .object({
    id: TurnId,
    session_id: SessionId,
    ordinal: z.number().int(),
    state: TurnState,
    prompt: z.string(),
    operation_key: z.string().nullable(),
    request_fingerprint: z.string(),
    role: z.string().nullable(),
    step: z.number().int(),
    error: z.string().nullable(),
    stop: json.pipe(TurnStop).nullable(),
    agent: z.string(),
    model: z.string().nullable(),
    effort: ReasoningEffort.nullable(),
    attachments: json.pipe(z.array(z.discriminatedUnion("type", [ReferencePart, ImagePart]))),
    created_at: z.string(),
    updated_at: z.string(),
    ended_at: z.string().nullable(),
    reverted_by: z.string().nullable(),
  })
  .transform(
    (row): TurnRecord => ({
      id: row.id,
      sessionId: row.session_id,
      ordinal: row.ordinal,
      state: row.state,
      prompt: row.prompt,
      operationKey: row.operation_key,
      requestFingerprint: row.request_fingerprint,
      ...(row.role === null ? {} : { role: row.role }),
      step: row.step,
      error: row.error,
      stop: row.stop,
      agent: row.agent,
      model: row.model,
      effort: row.effort,
      attachments: row.attachments,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      endedAt: row.ended_at,
      revertedBy: row.reverted_by,
    }),
  );

const SteerRow = z
  .object({
    id: SteerId,
    session_id: SessionId,
    turn_id: TurnId,
    text: z.string(),
    status: SteerStatus,
    operation_key: z.string().nullable(),
    step: z.number().int().nullable(),
    created_at: z.string(),
    updated_at: z.string(),
  })
  .transform(
    (row): SteerRecord => ({
      id: row.id,
      sessionId: row.session_id,
      turnId: row.turn_id,
      text: row.text,
      status: row.status,
      operationKey: row.operation_key,
      step: row.step,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    }),
  );

const ToolCallRow = z
  .object({
    id: z.string(),
    turn_id: TurnId,
    step: z.number().int(),
    position: z.number().int(),
    provider_call_id: z.string(),
    name: z.string(),
    args: json,
    effect: ToolEffect,
    idempotency_key: z.string(),
    status: ToolCallStatus,
    output: z.string().nullable(),
    is_error: z.number().int().nullable(),
    edited_files: json.pipe(z.array(z.string())),
    created_at: z.string(),
    started_at: z.string().nullable(),
    ended_at: z.string().nullable(),
  })
  .transform(
    (row): ToolCallRecord => ({
      id: row.id,
      turnId: row.turn_id,
      step: row.step,
      position: row.position,
      providerCallId: row.provider_call_id,
      name: row.name,
      args: row.args,
      effect: row.effect,
      idempotencyKey: row.idempotency_key,
      status: row.status,
      output: row.output,
      isError: row.is_error === null ? null : row.is_error !== 0,
      editedFiles: row.edited_files,
      createdAt: row.created_at,
      startedAt: row.started_at,
      endedAt: row.ended_at,
    }),
  );

const MessageRow = z
  .object({ role: HistoryMessage.shape.role, content: json.pipe(z.array(ContentPart)) })
  .transform((row): HistoryMessage => ({ role: row.role, content: row.content }));

const StoredMessageRow = z
  .object({ turn_id: TurnId, ordinal: z.number().int(), role: HistoryMessage.shape.role, content: json.pipe(z.array(ContentPart)), created_at: z.string() })
  .transform((row): StoredMessageRecord => ({ turnId: row.turn_id, ordinal: row.ordinal, message: { role: row.role, content: row.content }, createdAt: row.created_at }));

const ApprovalRow = z
  .object({ id: ApprovalId, tool_call_id: z.string(), turn_id: TurnId, created_at: z.string() })
  .transform((row): ApprovalRecord => ({ id: row.id, toolCallId: row.tool_call_id, turnId: row.turn_id, createdAt: row.created_at }));

const TransitionRow = z
  .object({ seq: z.number().int(), from_state: TurnState.nullable(), to_state: TurnState, reason: z.string().nullable(), at: z.string() })
  .transform((row): TransitionRecord => ({ seq: row.seq, from: row.from_state, to: row.to_state, reason: row.reason, at: row.at }));

const CountRow = z.object({ n: z.number().int() });
const ToolUsageRow = z.object({ name: z.string(), recent_calls: z.number().int(), last_at: z.string() }).transform((row) => ({ name: row.name, recentCalls: row.recent_calls, lastAt: row.last_at }));
/** One tool's stored calls: how many since a time, and when it was last called at all. */
export type ToolUsageRecord = z.output<typeof ToolUsageRow>;

/** Turns, their history, tool calls, approvals, steering messages, and attention cards: one database, so one transaction covers them all. */
export interface TurnStore extends AttentionStore, CheckpointStore {
  /** Run `fn` in one SQLite transaction. Nested calls join the outer transaction. */
  transaction<T>(fn: () => T): T;
  /** A new turn has no stop yet; one is set by the transition that ends it. */
  insertTurn(turn: Omit<TurnRecord, "stop" | "revertedBy">): void;
  getTurn(id: TurnIdType): TurnRecord | undefined;
  findByOperationKey(sessionId: SessionIdType, operationKey: string): TurnRecord | undefined;
  listTurns(sessionId: SessionIdType): TurnRecord[];
  listByStates(states: readonly TurnState[]): TurnRecord[];
  nextOrdinal(sessionId: SessionIdType): number;
  /** Compare-and-swap the state and record the transition. Throws TransitionConflictError if `from` is stale. */
  transition(input: TransitionInput): void;
  transitions(turnId: TurnIdType): TransitionRecord[];
  appendMessage(input: { readonly sessionId: SessionIdType; readonly turnId: TurnIdType; readonly message: HistoryMessage; readonly at: string }): number;
  /** The session's history for the model, without the turns a rewind hid. */
  history(sessionId: SessionIdType): HistoryMessage[];
  /** The session's history with each message's turn, position, and time, without the turns a rewind hid. */
  storedMessages(sessionId: SessionIdType): StoredMessageRecord[];
  /** The first admitted prompt text plus injected steering. Null until UserPromptSubmit commits. */
  admittedPrompt(turnId: TurnIdType): string | null;
  /** Canonical dialogue for routing, with intact text from at most eight recent messages. */
  routingDialogue(turnId: TurnIdType): { prompt: string; ordinal: number; recent: string[] } | null;
  lastAssistantOrdinal(turnId: TurnIdType): number | null;
  recentToolExchanges(sessionId: SessionIdType): { id: string; name: string; args: unknown; outputBytes: number }[];
  turnMessages(turnId: TurnIdType): HistoryMessage[];
  /** Add text to the session search index (prompts, replies, and steering messages). */
  indexText(input: { readonly sessionId: SessionIdType; readonly turnId: TurnIdType; readonly role: "user" | "assistant"; readonly text: string }): void;
  insertSteer(steer: SteerRecord): void;
  findSteerByOperationKey(sessionId: SessionIdType, operationKey: string): SteerRecord | undefined;
  steersForTurn(turnId: TurnIdType): SteerRecord[];
  /** Set a steering message's result. Only a pending one changes; returns whether it did. */
  settleSteer(input: { readonly id: SteerIdType; readonly status: Exclude<SteerStatus, "pending">; readonly step: number | null; readonly at: string }): boolean;
  insertToolCalls(calls: readonly ToolCallRecord[]): void;
  updateToolCall(id: string, patch: ToolCallPatch): void;
  toolCallsForStep(turnId: TurnIdType, step: number): ToolCallRecord[];
  toolCallsForTurn(turnId: TurnIdType): ToolCallRecord[];
  /** Every tool whose name starts with `prefix` that was ever called: its calls since `since` (ISO time) and its last call. */
  toolUsage(input: { readonly prefix: string; readonly since: string }): ToolUsageRecord[];
  insertApproval(approval: ApprovalRecord): void;
  /** Delete and return the approval. A second claim of the same id returns undefined (single use). */
  claimApproval(id: ApprovalIdType): ApprovalRecord | undefined;
  pendingApprovals(turnId: TurnIdType): ApprovalRecord[];
}

export function createTurnStore(db: Db): TurnStore {
  const statements = {
    insertTurn: db.prepare(
      `INSERT INTO turns (id, session_id, ordinal, state, prompt, operation_key, request_fingerprint, role, step, error, agent, model, effort, attachments, created_at, updated_at, ended_at)
       VALUES (@id, @sessionId, @ordinal, @state, @prompt, @operationKey, @requestFingerprint, @role, @step, @error, @agent, @model, @effort, @attachments, @createdAt, @updatedAt, @endedAt)`,
    ),
    storedMessages: db.prepare(
      "SELECT m.turn_id, m.ordinal, m.role, m.content, m.created_at FROM messages m JOIN turns t ON t.id = m.turn_id WHERE m.session_id = ? AND t.reverted_by IS NULL ORDER BY m.ordinal",
    ),
    indexText: db.prepare("INSERT INTO message_search (text, session_id, turn_id, role) VALUES (?, ?, ?, ?)"),
    insertSteer: db.prepare(
      `INSERT INTO steers (id, session_id, turn_id, text, status, operation_key, step, created_at, updated_at)
       VALUES (@id, @sessionId, @turnId, @text, @status, @operationKey, @step, @createdAt, @updatedAt)`,
    ),
    steerByKey: db.prepare("SELECT * FROM steers WHERE session_id = ? AND operation_key = ?"),
    steersForTurn: db.prepare("SELECT * FROM steers WHERE turn_id = ? ORDER BY created_at, id"),
    injectedSteers: db.prepare("SELECT text FROM steers WHERE turn_id = ? AND status = 'injected' ORDER BY created_at, id"),
    settleSteer: db.prepare("UPDATE steers SET status = @status, step = @step, updated_at = @at WHERE id = @id AND status = 'pending'"),
    turnById: db.prepare("SELECT * FROM turns WHERE id = ?"),
    turnByKey: db.prepare("SELECT * FROM turns WHERE session_id = ? AND operation_key = ?"),
    turnsBySession: db.prepare("SELECT * FROM turns WHERE session_id = ? ORDER BY ordinal"),
    turnsByStates: db.prepare("SELECT * FROM turns WHERE state IN (SELECT value FROM json_each(?)) ORDER BY created_at, ordinal"),
    maxOrdinal: db.prepare("SELECT COALESCE(MAX(ordinal), 0) AS n FROM turns WHERE session_id = ?"),
    updateState: db.prepare(
      `UPDATE turns SET state = @to, updated_at = @at,
         step = COALESCE(@step, step),
         error = CASE WHEN @setError = 1 THEN @error ELSE error END,
         ended_at = CASE WHEN @setEnded = 1 THEN @endedAt ELSE ended_at END,
         stop = COALESCE(@stop, stop)
       WHERE id = @turnId AND state = @from`,
    ),
    maxTransition: db.prepare("SELECT COALESCE(MAX(seq), 0) AS n FROM turn_transitions WHERE turn_id = ?"),
    insertTransition: db.prepare("INSERT INTO turn_transitions (turn_id, seq, from_state, to_state, reason, at) VALUES (?, ?, ?, ?, ?, ?)"),
    transitions: db.prepare("SELECT seq, from_state, to_state, reason, at FROM turn_transitions WHERE turn_id = ? ORDER BY seq"),
    maxMessage: db.prepare("SELECT COALESCE(MAX(ordinal), 0) AS n FROM messages WHERE session_id = ?"),
    insertMessage: db.prepare("INSERT INTO messages (session_id, ordinal, turn_id, role, content, created_at) VALUES (?, ?, ?, ?, ?, ?)"),
    history: db.prepare("SELECT m.role, m.content FROM messages m JOIN turns t ON t.id = m.turn_id WHERE m.session_id = ? AND t.reverted_by IS NULL ORDER BY m.ordinal"),
    admittedPrompt: db.prepare("SELECT m.session_id AS sessionId, m.ordinal, CASE WHEN json_extract(m.content, '$[0].type') = 'text' THEN json_extract(m.content, '$[0].text') END AS prompt FROM messages m JOIN turns t ON t.id = m.turn_id WHERE m.turn_id = ? AND m.role = 'user' AND t.reverted_by IS NULL ORDER BY m.ordinal LIMIT 1"),
    recentDialogue: db.prepare(`WITH recent AS MATERIALIZED (
      SELECT m.rowid AS id FROM messages m JOIN turns t ON t.id = m.turn_id
      WHERE m.session_id = ? AND t.reverted_by IS NULL ORDER BY m.ordinal DESC LIMIT 8
    )
    SELECT part.value ->> '$.text' AS text FROM recent
    JOIN messages m ON m.rowid = recent.id JOIN json_each(m.content) part
    WHERE part.value ->> '$.type' = 'text' AND (
      m.role = 'assistant'
      OR (part.key = 0 AND m.ordinal = (SELECT MIN(first.ordinal) FROM messages first WHERE first.turn_id = m.turn_id AND first.role = 'user'))
      OR (m.role = 'user' AND EXISTS (SELECT 1 FROM steers s WHERE s.id = part.value ->> '$.steerId' AND s.turn_id = m.turn_id AND s.status = 'injected'))
    ) ORDER BY m.ordinal DESC, part.key DESC LIMIT 8`),
    lastAssistantOrdinal: db.prepare("SELECT m.ordinal FROM messages m JOIN turns t ON t.id = m.turn_id WHERE m.turn_id = ? AND m.role = 'assistant' AND t.reverted_by IS NULL ORDER BY m.ordinal DESC LIMIT 1"),
    recentToolExchanges: db.prepare(`SELECT c.id, c.name, c.args, octet_length(c.output) AS outputBytes
      FROM turns t JOIN tool_calls c ON c.turn_id = t.id
      WHERE t.session_id = ? AND t.reverted_by IS NULL AND c.output IS NOT NULL
      ORDER BY t.ordinal DESC, c.step DESC, c.position DESC LIMIT 16`),
    turnMessages: db.prepare("SELECT role, content FROM messages WHERE turn_id = ? ORDER BY ordinal"),
    insertToolCall: db.prepare(
      `INSERT INTO tool_calls (id, turn_id, step, position, provider_call_id, name, args, effect, idempotency_key, status, output, is_error, edited_files, created_at, started_at, ended_at)
       VALUES (@id, @turnId, @step, @position, @providerCallId, @name, @args, @effect, @idempotencyKey, @status, @output, @isError, @editedFiles, @createdAt, @startedAt, @endedAt)`,
    ),
    updateToolCall: db.prepare(
      `UPDATE tool_calls SET status = @status,
         output = COALESCE(@output, output),
         is_error = COALESCE(@isError, is_error),
         started_at = COALESCE(@startedAt, started_at),
         ended_at = COALESCE(@endedAt, ended_at),
         edited_files = COALESCE(@editedFiles, edited_files)
       WHERE id = @id`,
    ),
    toolCallsForStep: db.prepare("SELECT * FROM tool_calls WHERE turn_id = ? AND step = ? ORDER BY position"),
    toolCallsForTurn: db.prepare("SELECT * FROM tool_calls WHERE turn_id = ? ORDER BY step, position"),
    toolUsage: db.prepare(
      "SELECT name, SUM(created_at >= @since) AS recent_calls, MAX(created_at) AS last_at FROM tool_calls WHERE substr(name, 1, length(@prefix)) = @prefix GROUP BY name ORDER BY name",
    ),
    insertApproval: db.prepare("INSERT INTO approvals (id, tool_call_id, turn_id, created_at) VALUES (@id, @toolCallId, @turnId, @createdAt)"),
    claimApproval: db.prepare("DELETE FROM approvals WHERE id = ? RETURNING id, tool_call_id, turn_id, created_at"),
    pendingApprovals: db.prepare("SELECT * FROM approvals WHERE turn_id = ? ORDER BY created_at, id"),
  };

  const count = (row: unknown): number => CountRow.parse(row).n;
  const turnOrUndefined = (row: unknown): TurnRecord | undefined => (row === undefined ? undefined : TurnRow.parse(row));

  const admitted = (turnId: TurnIdType) => {
    const row = statements.admittedPrompt.get(turnId);
    if (!row) return null;
    const first = z.object({ sessionId: SessionId, ordinal: z.number().int(), prompt: z.string().nullable() }).parse(row);
    if (first.prompt === null) return null;
    const steers = statements.injectedSteers.all(turnId).map(row => z.object({ text: z.string() }).parse(row).text);
    return { sessionId: first.sessionId, ordinal: first.ordinal, prompt: [first.prompt, ...steers].join("\n\n") };
  };
  const store: TurnStore = {
    ...createAttentionStore(db),
    ...createCheckpointStore(db),
    transaction(fn) {
      return guarded("transaction", () => db.transaction(fn)());
    },
    insertTurn(turn) {
      guarded("insert turn", () =>
        db.transaction(() => {
          statements.insertTurn.run({ ...turn, role: turn.role ?? null, attachments: JSON.stringify(turn.attachments) });
          statements.insertTransition.run(turn.id, 1, null, turn.state, null, turn.createdAt);
        })(),
      );
    },
    getTurn(id) {
      return guarded("get turn", () => turnOrUndefined(statements.turnById.get(id)));
    },
    findByOperationKey(sessionId, operationKey) {
      return guarded("find turn by operation key", () => turnOrUndefined(statements.turnByKey.get(sessionId, operationKey)));
    },
    listTurns(sessionId) {
      return guarded("list turns", () => statements.turnsBySession.all(sessionId).map((row) => TurnRow.parse(row)));
    },
    listByStates(states) {
      return guarded("list turns by state", () => statements.turnsByStates.all(JSON.stringify(states)).map((row) => TurnRow.parse(row)));
    },
    nextOrdinal(sessionId) {
      return guarded("next turn ordinal", () => count(statements.maxOrdinal.get(sessionId)) + 1);
    },
    transition(input) {
      guarded("transition turn", () =>
        db.transaction(() => {
          const changed = statements.updateState.run({
            turnId: input.turnId,
            from: input.from,
            to: input.to,
            at: input.at,
            step: input.step ?? null,
            setError: input.error === undefined ? 0 : 1,
            error: input.error ?? null,
            setEnded: input.endedAt === undefined ? 0 : 1,
            endedAt: input.endedAt ?? null,
            stop: input.stop === undefined ? null : JSON.stringify(input.stop),
          }).changes;
          if (changed !== 1) throw new TransitionConflictError(`Turn ${input.turnId} is not in state ${input.from}`);
          const seq = count(statements.maxTransition.get(input.turnId)) + 1;
          statements.insertTransition.run(input.turnId, seq, input.from, input.to, input.reason ?? null, input.at);
        })(),
      );
    },
    transitions(turnId) {
      return guarded("list transitions", () => statements.transitions.all(turnId).map((row) => TransitionRow.parse(row)));
    },
    appendMessage({ sessionId, turnId, message, at }) {
      return guarded("append message", () =>
        db.transaction(() => {
          const ordinal = count(statements.maxMessage.get(sessionId)) + 1;
          statements.insertMessage.run(sessionId, ordinal, turnId, message.role, JSON.stringify(message.content), at);
          return ordinal;
        })(),
      );
    },
    history(sessionId) {
      return guarded("read history", () => statements.history.all(sessionId).map((row) => MessageRow.parse(row)));
    },
    admittedPrompt(turnId) {
      return guarded("read admitted prompt", () => admitted(turnId)?.prompt ?? null);
    },
    routingDialogue(turnId) {
      return guarded("read admitted routing dialogue", () => {
        const first = admitted(turnId);
        if (!first) return null;
        const recent = statements.recentDialogue.all(first.sessionId).reverse().map(row => z.object({ text: z.string() }).parse(row).text);
        return { prompt: first.prompt, ordinal: first.ordinal, recent };
      });
    },
    lastAssistantOrdinal(turnId) {
      return guarded("read assistant message position", () => {
        const row = statements.lastAssistantOrdinal.get(turnId);
        return row ? z.object({ ordinal: z.number().int() }).parse(row).ordinal : null;
      });
    },
    recentToolExchanges(sessionId) {
      return guarded("read recent tool exchanges", () => statements.recentToolExchanges.all(sessionId).reverse().map(row =>
        z.object({ id: z.string(), name: z.string(), args: json, outputBytes: z.number().int().nonnegative() }).parse(row)));
    },
    turnMessages(turnId) {
      return guarded("read turn messages", () => statements.turnMessages.all(turnId).map((row) => MessageRow.parse(row)));
    },
    storedMessages(sessionId) {
      return guarded("read stored messages", () => statements.storedMessages.all(sessionId).map((row) => StoredMessageRow.parse(row)));
    },
    indexText({ sessionId, turnId, role, text }) {
      if (text.trim() === "") return;
      guarded("index text", () => statements.indexText.run(text, sessionId, turnId, role));
    },
    insertSteer(steer) {
      guarded("insert steer", () => statements.insertSteer.run(steer));
    },
    findSteerByOperationKey(sessionId, operationKey) {
      return guarded("find steer by operation key", () => {
        const row: unknown = statements.steerByKey.get(sessionId, operationKey);
        return row === undefined ? undefined : SteerRow.parse(row);
      });
    },
    steersForTurn(turnId) {
      return guarded("list steers", () => statements.steersForTurn.all(turnId).map((row) => SteerRow.parse(row)));
    },
    settleSteer({ id, status, step, at }) {
      return guarded("settle steer", () => statements.settleSteer.run({ id, status, step, at }).changes === 1);
    },
    insertToolCalls(calls) {
      guarded("insert tool calls", () =>
        db.transaction(() => {
          for (const call of calls) {
            statements.insertToolCall.run({
              ...call,
              args: JSON.stringify(call.args ?? null),
              isError: call.isError === null ? null : call.isError ? 1 : 0,
              editedFiles: JSON.stringify(call.editedFiles),
            });
          }
        })(),
      );
    },
    updateToolCall(id, patch) {
      guarded("update tool call", () => {
        const changed = statements.updateToolCall.run({
          id,
          status: patch.status,
          output: patch.output ?? null,
          isError: patch.isError === undefined ? null : patch.isError ? 1 : 0,
          startedAt: patch.startedAt ?? null,
          endedAt: patch.endedAt ?? null,
          editedFiles: patch.editedFiles === undefined ? null : JSON.stringify(patch.editedFiles),
        }).changes;
        if (changed !== 1) throw new Error(`No tool call ${id}`);
      });
    },
    toolCallsForStep(turnId, step) {
      return guarded("read tool calls", () => statements.toolCallsForStep.all(turnId, step).map((row) => ToolCallRow.parse(row)));
    },
    toolCallsForTurn(turnId) {
      return guarded("read tool calls", () => statements.toolCallsForTurn.all(turnId).map((row) => ToolCallRow.parse(row)));
    },
    toolUsage(input) {
      return guarded("read tool usage", () => statements.toolUsage.all({ prefix: input.prefix, since: input.since }).map((row) => ToolUsageRow.parse(row)));
    },
    insertApproval(approval) {
      guarded("insert approval", () => statements.insertApproval.run(approval));
    },
    claimApproval(id) {
      return guarded("claim approval", () => {
        const row: unknown = statements.claimApproval.get(id);
        return row === undefined ? undefined : ApprovalRow.parse(row);
      });
    },
    pendingApprovals(turnId) {
      return guarded("list approvals", () => statements.pendingApprovals.all(turnId).map((row) => ApprovalRow.parse(row)));
    },
  };
  return store;
}
