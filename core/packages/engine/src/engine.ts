import path from "node:path";
import { pathBelow, Redactor } from "@mermaide/policy";
import {
  CreateSessionRequest,
  err,
  ok,
  SessionExportQuery,
  SessionSearchQuery,
  UpdateSessionRequest,
  type AgentSummary,
  type Result,
  type Session,
  type SessionExport,
  type SessionId,
  type SessionSearchResult,
  type SessionParent,
  type StoredMessage,
  type TodoList,
  type PromptContext,
  type ProjectSetup,
  type ProjectSetupTarget,
  StartProjectSetupRequest,
  type Turn,
  type TurnId,
  type TurnResultPreview,
} from "@mermaide/protocol";
import { StoreError, type JobStore, type SessionPatch, type SessionStore, type TodoStore, type TurnStore } from "@mermaide/storage";
import { DEFAULT_AGENT } from "./agents.ts";
import { defaultPromptLibrary, type PromptTemplate } from "./prompt/library.ts";
import type { EngineError } from "./errors.ts";
import { EventBus } from "./events.ts";
import { defaultIds, type IdSource } from "./ids.ts";
import { searchSessions } from "./search.ts";
import { exportSession, toStoredParts } from "./session-export.ts";
import { ChangeReview, type CheckpointSource } from "./review/changes.ts";
import { TurnEngine, type TurnEngineDeps } from "./turn/turn-engine.ts";
import { taskTool, type SubagentHost } from "./subagent.ts";
import { todoList, todoTool } from "./todo.ts";
import { PROJECT_SETUP_AGENT, type AgentRegistry } from "./agents.ts";
import { SessionWriteAllowances } from "./setup/allowances.ts";
import { projectSetupPrompt } from "./setup/project-setup.ts";

export interface EngineDeps extends Pick<TurnEngineDeps, "audit" | "jobs" | "jobRecovery" | "model" | "tools" | "toolSource" | "policy" | "redactor" | "limits" | "timeouts" | "compact" | "delay" | "stallRetryMs" | "agents" | "checkModel" | "titler" | "review" | "loopGuards" | "loopCheck" | "exclusion" | "hooks" | "onModelStep" | "prompt" | "compaction" | "contextBudget" | "captureToolOutput" | "toolOutputAdmission" | "routing" | "permissionReviewer" | "decisions"> {
  readonly sessions: SessionStore;
  readonly turns: TurnStore;
  readonly clock?: () => number;
  readonly ids?: IdSource;
  readonly eventCapacity?: number;
  /**
   * The workspace's shadow-git snapshots, or why there are none (git missing). With either, every
   * turn is checkpointed before its first edit (a missing git blocks edits), and review, hunk
   * decisions, and rewind work (task 3.5). Without it, turns aren't checkpointed.
   */
  readonly checkpoints?: CheckpointSource;
  /** Where change review logs what went wrong. */
  readonly log?: (message: string, data: Record<string, unknown>) => void;
  /** Each session's todo list. With it, the agent gets the `todo` tool and `getTodos` works. */
  readonly todos?: TodoStore;
  /** Give the agent the `task` tool, which starts subagents in child sessions (R9.2). */
  readonly subagents?: boolean;
}

/** Turn states after which a subagent's turn won't continue on its own. */
const ENDED = new Set<Turn["state"]>(["completed", "failed", "interrupted"]);

const invalid = (issues: readonly { readonly path: readonly PropertyKey[]; readonly message: string }[]): EngineError => ({
  kind: "invalid_input",
  message: issues.map((issue) => `${issue.path.map(String).join(".") || "body"}: ${issue.message}`).join("; "),
});

/**
 * The Mermaide agent engine. Every client (IDE, CLI, ACP adapter) talks to it through
 * the server; nothing else holds engine state.
 */
export class Engine implements SubagentHost {
  readonly events: EventBus;
  readonly turns: TurnEngine;
  /** Change review and rewind; undefined when the Core runs without checkpoints. */
  readonly changes: ChangeReview | undefined;
  /** Session-scoped write allowances (project setup's drafts); in memory only. */
  readonly allowances = new SessionWriteAllowances();
  readonly #sessions: SessionStore;
  readonly #store: TurnStore;
  readonly #clock: () => number;
  readonly #ids: IdSource;
  readonly #checkModel: EngineDeps["checkModel"];
  readonly #todos: TodoStore | undefined;
  readonly #jobs: JobStore | undefined;
  readonly #jobRedactor: NonNullable<EngineDeps["redactor"]>;

  constructor(deps: EngineDeps) {
    this.#jobs = deps.jobs;
    this.#jobRedactor = deps.redactor ?? new Redactor();
    this.#sessions = deps.sessions;
    this.#store = deps.turns;
    this.#clock = deps.clock ?? Date.now;
    this.#ids = deps.ids ?? defaultIds(this.#clock);
    this.#checkModel = deps.checkModel;
    this.events = new EventBus({ capacity: deps.eventCapacity ?? 10_000, clock: this.#clock });
    this.#todos = deps.todos;
    const { sessions, turns, clock: _clock, ids: _ids, eventCapacity: _capacity, checkpoints, log, todos, subagents, ...turnOptions } = deps;
    // The core tools that live in the engine: `todo` needs the session store, `task` the engine itself.
    const tools = [...(turnOptions.tools ?? []), ...(todos ? [todoTool({ store: todos, events: this.events, clock: this.#clock })] : []), ...(subagents ? [taskTool(() => this)] : [])];
    this.changes = checkpoints ? new ChangeReview({ turns, sessions, events: this.events, clock: this.#clock, checkpoints, ...(log ? { log } : {}), ...(deps.routing ? { reviewed: (input) => deps.routing!.review(input) } : {}) }) : undefined;
    const review = turnOptions.review ?? this.changes;
    this.turns = new TurnEngine({ ...turnOptions, ...(todos ? { todos } : {}), tools, allowances: this.allowances, ...(review ? { review } : {}), ...(this.changes ? { checkpoints: this.changes } : {}), sessions, turns, events: this.events, clock: this.#clock, ids: this.#ids });
    this.changes?.attach(this.turns.reviewHost);
  }

  createSession(input: unknown): Result<Session, EngineError> {
    const parsed = CreateSessionRequest.safeParse(input ?? {});
    if (!parsed.success) return err(invalid(parsed.error.issues));
    const agent = parsed.data.agent ?? DEFAULT_AGENT;
    if (!this.turns.agents.get(agent)) return err({ kind: "invalid_input", message: `agent: no agent named ${agent}` });
    const model = parsed.data.model ?? null;
    const effort = parsed.data.effort ?? null;
    const refused = this.#checkModel?.({ model, effort }) ?? null;
    if (refused) return err({ kind: "invalid_input", message: refused });
    const now = new Date(this.#clock()).toISOString();
    const session: Session = {
      id: this.#ids.session(),
      title: parsed.data.title ?? "New session",
      titleSource: parsed.data.title === undefined ? "default" : "user",
      type: parsed.data.type,
      mode: parsed.data.mode,
      status: "idle",
      pinned: false,
      model,
      effort,
      agent,
      revert: null,
      parent: null,
      createdAt: now,
      updatedAt: now,
    };
    try {
      this.#sessions.insert(session);
    } catch (error) {
      if (error instanceof StoreError) return err({ kind: "storage", message: error.message });
      throw error;
    }
    this.events.emit({ type: "session.created", data: { sessionId: session.id } });
    return ok(session);
  }

  getSession(id: SessionId): Result<Session, EngineError> {
    const session = this.#sessions.get(id);
    return session ? ok(session) : err({ kind: "not_found", message: `No session ${id}` });
  }

  listSessions(): Session[] {
    return this.#sessions.list();
  }

  /**
   * Rename or pin a session, or change the agent, model, or effort its next turns use (R2.10,
   * R2.11, R9.3). Turns already queued keep what they were sent with, and history is untouched.
   */
  updateSession(id: SessionId, input: unknown): Result<Session, EngineError> {
    const parsed = UpdateSessionRequest.safeParse(input ?? {});
    if (!parsed.success) return err(invalid(parsed.error.issues));
    return this.#guard(() => {
      const session = this.#sessions.get(id);
      if (!session) return err({ kind: "not_found", message: `No session ${id}` });
      const { title, pinned, agent, mode } = parsed.data;
      if (agent !== undefined && !this.turns.agents.get(agent)) return err({ kind: "invalid_input", message: `agent: no agent named ${agent}` });
      const model = parsed.data.model === undefined ? session.model : parsed.data.model;
      let effort = parsed.data.effort === undefined ? session.effort : parsed.data.effort;
      const changesModel = parsed.data.model !== undefined || parsed.data.effort !== undefined;
      if (changesModel) {
        let refused = this.#checkModel?.({ model, effort }) ?? null;
        // A new model without an effort of its own drops an effort it doesn't support, instead of failing.
        if (refused && parsed.data.effort === undefined && effort !== null && (this.#checkModel?.({ model, effort: null }) ?? null) === null) {
          effort = null;
          refused = null;
        }
        if (refused) return err({ kind: "invalid_input", message: refused });
      }
      const patch: SessionPatch = {
        ...(title === undefined ? {} : { title, titleSource: "user" as const }),
        ...(pinned === undefined ? {} : { pinned }),
        ...(agent === undefined ? {} : { agent }),
        ...(mode === undefined ? {} : { mode }),
        ...(changesModel ? { model, effort } : {}),
      };
      this.#sessions.update(id, patch, new Date(this.#clock()).toISOString());
      this.events.emit({ type: "session.updated", data: { sessionId: id } });
      return this.getSession(id);
    });
  }

  /** The session's stored messages, without image data or reference text. */
  listMessages(id: SessionId): Result<StoredMessage[], EngineError> {
    return this.#guard(() => {
      if (!this.#sessions.get(id)) return err({ kind: "not_found", message: `No session ${id}` });
      return ok(this.#store.storedMessages(id).map((record) => ({ turnId: record.turnId, ordinal: record.ordinal, role: record.message.role, parts: toStoredParts(record.message.content), createdAt: record.createdAt })));
    });
  }

  getTurnResult(id: TurnId): Result<TurnResultPreview, EngineError> {
    return this.#guard(() => {
      const found = this.turns.get(id); if (!found.ok) return found;
      const turn = found.value;
      const reply = turn.reverted ? undefined : this.#store.turnMessages(id).filter(message => message.role === "assistant" && message.content.some(part => part.type === "text")).at(-1);
      const output = reply?.content.filter(part => part.type === "text").map(part => part.text).join("\n") ?? "";
      const text = output.slice(0, 1300).replace(/[\uD800-\uDBFF]$/, "");
      return ok({ turnId: id, sessionId: turn.sessionId, state: turn.state, text, truncated: output.length > text.length, reverted: turn.reverted });
    });
  }

  exportSession(id: SessionId, query: unknown): Result<SessionExport, EngineError> {
    const parsed = SessionExportQuery.safeParse(query ?? {});
    if (!parsed.success) return err(invalid(parsed.error.issues));
    return this.#guard(() => {
      const session = this.#sessions.get(id);
      if (!session) return err({ kind: "not_found", message: `No session ${id}` });
      const turns = this.turns.list(id);
      if (!turns.ok) return turns;
      return ok(exportSession({ session, turns: turns.value, messages: this.#store.storedMessages(id), format: parsed.data.format, now: new Date(this.#clock()).toISOString(), toolCalls: (turnId) => this.#store.toolCallsForTurn(turnId) }));
    });
  }

  searchSessions(query: unknown): Result<SessionSearchResult, EngineError> {
    const parsed = SessionSearchQuery.safeParse(query ?? {});
    if (!parsed.success) return err(invalid(parsed.error.issues));
    return this.#guard(() => ok(searchSessions(this.#sessions, parsed.data.q, parsed.data.limit)));
  }

  /** The session's todo list (empty until the agent writes one). Unavailable when the Core keeps none. */
  getTodos(id: SessionId): Result<TodoList, EngineError> {
    return this.#guard(() => {
      if (!this.#todos) return err({ kind: "unavailable", message: "This Core keeps no todo lists." });
      if (!this.#sessions.get(id)) return err({ kind: "not_found", message: `No session ${id}` });
      return ok(todoList(this.#todos, id));
    });
  }

  /**
   * Set up the project (`/init`, R4.6): a Supervised session running the project-setup agent, its
   * first turn asking for the four drafts at `targets`, and an allowance for exactly those files
   * (under `root`, the workspace) so the drafts reach change review without permission cards.
   */
  startProjectSetup(input: { readonly root: string; readonly targets: readonly ProjectSetupTarget[]; readonly request?: unknown }): Result<ProjectSetup, EngineError> {
    const parsed = StartProjectSetupRequest.safeParse(input.request ?? {});
    if (!parsed.success) return err(invalid(parsed.error.issues));
    const documents = new Set(input.targets.map((target) => target.document));
    if (input.targets.length !== 4 || documents.size !== 4) return err({ kind: "invalid_input", message: "Project setup needs one target for each of product, tech, structure, and agents" });
    const files: string[] = [];
    for (const target of input.targets) {
      const file = path.resolve(input.root, target.path);
      const relative = pathBelow(input.root, file);
      if (path.isAbsolute(target.path) || relative === undefined || relative === "") return err({ kind: "invalid_input", message: `A setup target must be inside the workspace: ${target.path}` });
      files.push(file);
    }
    const created = this.createSession({ title: "Project setup", type: "vibe", mode: "supervised", agent: PROJECT_SETUP_AGENT, ...(parsed.data.model === undefined ? {} : { model: parsed.data.model }), ...(parsed.data.effort === undefined ? {} : { effort: parsed.data.effort }) });
    if (!created.ok) return created;
    const sessionId = created.value.id;
    this.allowances.grant({ sessionId, agent: PROJECT_SETUP_AGENT, files });
    const turn = this.turns.submit(sessionId, { prompt: projectSetupPrompt(input.targets), agent: PROJECT_SETUP_AGENT });
    if (!turn.ok) {
      this.allowances.revoke(sessionId);
      return turn;
    }
    const session = this.getSession(sessionId);
    return session.ok ? ok({ session: session.value, turn: turn.value, targets: [...input.targets] }) : session;
  }

  /** The system prompt's sections and token counts for the session's last model call (R17.6). */
  getPromptContext(id: SessionId): Result<PromptContext, EngineError> {
    return this.turns.promptContext(id);
  }

  // ── Subagents (the `task` tool's host, R9.2) ───────────────────────────────────

  get agents(): AgentRegistry {
    return this.turns.agents;
  }

  parentOf(sessionId: SessionId): SessionParent | null {
    return this.#sessions.get(sessionId)?.parent ?? null;
  }

  /** The call's child session (made once, found again by the call id) and its one turn (idempotent by the call id). */
  start(input: { readonly parent: SessionParent; readonly agent: string; readonly title: string; readonly prompt: string; readonly model: string | null; readonly inheritedToolTags?: readonly string[]; readonly inheritedPermissions?: readonly import("@mermaide/policy").LayerInput[] }): Result<{ readonly sessionId: SessionId; readonly turnId: TurnId }, EngineError> {
    return this.#guard(() => {
      const parent = this.#sessions.get(input.parent.sessionId);
      if (!parent) return err({ kind: "not_found", message: `No session ${input.parent.sessionId}` });
      const parentTurn = this.#store.listTurns(parent.id).find(turn => this.#store.toolCallsForTurn(turn.id).some(call => call.id === input.parent.toolCallId));
      const admit = () => {
        let child = this.#sessions.childOf(input.parent.toolCallId);
        if (!child) {
          const now = new Date(this.#clock()).toISOString();
          child = { id: this.#ids.session(), title: input.title, titleSource: "user" as const, type: "vibe" as const, mode: "autopilot" as const, status: "idle" as const, pinned: false, model: input.model, effort: parent.effort, agent: input.agent, revert: null, parent: input.parent, createdAt: now, updatedAt: now };
          this.#sessions.insert(child);
        }
        const turn = this.turns.submit(child.id, { prompt: input.prompt, agent: input.agent, operationKey: `task:${input.parent.toolCallId}` }, input.inheritedPermissions, input.inheritedToolTags, this.#jobs !== undefined);
        if (!turn.ok) throw new DelegationAdmissionError(turn.error);
        if (this.#jobs && parentTurn) {
          this.#jobs.assign({ callId: input.parent.toolCallId, parentTurn: parentTurn.id, childTurn: turn.value.id, attempt: `${parentTurn.id}:${input.parent.toolCallId}` });
        }
        return {sessionId:child.id,turnId:turn.value.id};
      };
      try {
        const assigned = this.#jobs ? this.#jobs.transaction(admit) : admit();
        this.events.emit({ type:"session.created",data:{sessionId:assigned.sessionId} });
        if (this.#jobs) { if (parentTurn) this.#jobs.dispatched(input.parent.toolCallId); this.turns.dispatch(assigned.turnId); }
        return ok(assigned);
      } catch (error) { if (error instanceof DelegationAdmissionError) return err(error.detail); throw error; }
    });
  }

  delegationResult(callId: string): import("./turn/tools.ts").ToolOutput | undefined {
    const item = this.#jobs?.delegation(callId);
    return item?.state === "returned" ? item.result as import("./turn/tools.ts").ToolOutput : undefined;
  }

  acceptDelegationReturn(callId: string, turnId: TurnId, result: import("./turn/tools.ts").ToolOutput): import("./turn/tools.ts").ToolOutput {
    const assignment = this.#jobs?.delegation(callId);
    if (!this.#jobs || !assignment) return result;
    return this.#jobs.acceptReturn(callId,assignment.attempt,turnId,{...result,output:this.#jobRedactor.redact(result.output).text}) as import("./turn/tools.ts").ToolOutput;
  }

  whenEnded(turnId: TurnId, signal: AbortSignal): Promise<Turn | undefined> {
    return new Promise((resolve) => {
      const current = () => {
        const turn = this.turns.get(turnId);
        return turn.ok && ENDED.has(turn.value.state) ? turn.value : undefined;
      };
      const done = (turn: Turn | undefined) => {
        unsubscribe();
        signal.removeEventListener("abort", onAbort);
        resolve(turn);
      };
      const onAbort = () => done(undefined);
      const unsubscribe = this.events.subscribe((event) => {
        if (event.type !== "turn.state") return;
        const ended = current();
        if (ended) done(ended);
      });
      signal.addEventListener("abort", onAbort, { once: true });
      if (signal.aborted) return done(undefined);
      const ended = current();
      if (ended) done(ended);
    });
  }

  abort(turnId: TurnId): void {
    this.turns.abort(turnId);
  }

  finalText(turnId: TurnId): string {
    const messages = this.#store.turnMessages(turnId).filter((message) => message.role === "assistant");
    const last = messages.at(-1);
    return last ? last.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("") : "";
  }

  editedFiles(turnId: TurnId): readonly string[] {
    return this.turns.editedFiles(turnId);
  }

  listAgents(): AgentSummary[] {
    return this.turns.agents.list();
  }
  /** The prompt library's user-prompt templates (R35.2, R35.3). */
  listPromptTemplates(): PromptTemplate[] {
    return defaultPromptLibrary().templates();
  }

  /** Stop running turns without marking them interrupted; the next start recovers them. */
  close(): Promise<void> {
    return this.turns.close();
  }

  #guard<T>(run: () => Result<T, EngineError>): Result<T, EngineError> {
    try {
      return run();
    } catch (error) {
      if (error instanceof StoreError) return err({ kind: "storage", message: error.message });
      throw error;
    }
  }
}

class DelegationAdmissionError extends Error { readonly detail: EngineError; constructor(detail: EngineError) { super(detail.message); this.detail = detail; } }
