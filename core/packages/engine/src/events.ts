import { randomBytes } from "node:crypto";
import { EVENT_SCHEMA_VERSION, type Attention, type EventEnvelope, type McpStatusEvent, type Session, type SpecEvent, type SteerStatus, type TaskEvent, type BugfixEvent, type TodoList, type ToolCallStatus, type TurnState, type TurnStop } from "@mermaide/protocol";
import type { StoreErrorKind } from "@mermaide/storage";

export type NoticeKind =
  | "provider_error_retry"
  | "max_tokens_recovery"
  | "context_overflow_recovery"
  | "history_repaired"
  | "tool_output_retained"
  | "partial_stream"
  | "cut_off_dismissed"
  /** A loop guard warned the model (R2.7). */
  | "loop_warning";

/** Events the engine emits. Each variant has a `type` literal and its own data shape. */
export type EngineEvent =
  | { readonly type: "session.sources"; readonly data: { readonly sessionId: string } }
  | { readonly type: "session.artifacts"; readonly data: { readonly sessionId: string } }
  | { readonly type: "mermaide.board"; readonly data: { readonly epoch: string; readonly revision: number } }
  | { readonly type: "mermaide.board.stalled"; readonly data: { readonly epoch: string; readonly id: string; readonly episode: number } }
  | { readonly type: "mermaide.companion"; readonly data: import("@mermaide/protocol").CompanionStatus }
  | { readonly type: "mermaide.companion.handoff"; readonly data: { readonly sessionId: import("@mermaide/protocol").SessionId } }
  | { readonly type: "decision.recorded"; readonly data: import("@mermaide/protocol").DecisionRecord }
  | { readonly type: "monitor.attention"; readonly data: import("zod").infer<typeof import("@mermaide/protocol").MonitorEvent> }
  | { readonly type: "budget.warning"; readonly data: import("@mermaide/protocol").BudgetStatus }
  | { readonly type: "session.goal"; readonly data: import("@mermaide/protocol").SessionGoal }
  | { readonly type: "session.ended"; readonly data: { readonly sessionId: string } }
  | { readonly type: "memory.changed" | "mermaide.skills" | "config.changed" | "config.quarantined" | "processes.changed"; readonly data: Readonly<Record<string, never>> }
  | { readonly type: "session.context"; readonly data: { readonly sessionId: string } }
  | { readonly type: "session.created"; readonly data: { readonly sessionId: string } }
  | { readonly type: "session.status"; readonly data: { readonly sessionId: string; readonly status: Session["status"] } }
  | {
      readonly type: "turn.state";
      readonly data: {
        readonly sessionId: string;
        readonly turnId: string;
        readonly from: TurnState | null;
        readonly to: TurnState;
        readonly step: number;
        readonly reason: string | null;
        /** Why the Core stopped the turn on its own, when it did (R2.7). */
        readonly stop?: TurnStop;
      };
    }
  | { readonly type: "turn.delta"; readonly data: { readonly sessionId: string; readonly turnId: string; readonly step: number; readonly text: string } }
  /** The model's thinking as it streams (R2.10). */
  | { readonly type: "turn.reasoning"; readonly data: { readonly sessionId: string; readonly turnId: string; readonly step: number; readonly text: string } }
  /** A steering message was saved (`pending`), reached the model (`injected`), or couldn't (`dropped`). R2.9. */
  | {
      readonly type: "turn.steer";
      readonly data: {
        readonly sessionId: string;
        readonly turnId: string;
        readonly steerId: string;
        readonly text: string;
        readonly status: SteerStatus;
        readonly step: number | null;
      };
    }
  /** An attention card was raised, answered, or cancelled (R2.12). Every surface shows `attention` as it is now. */
  | { readonly type: "mermaide.attention"; readonly data: { readonly attention: Attention } }
  /** The agent's `todo` tool replaced the session's todo list. */
  | { readonly type: "session.todos"; readonly data: TodoList }
  /** A session's title, pin, agent, model, effort, or mode changed. */
  | { readonly type: "session.updated"; readonly data: { readonly sessionId: string } }
  /** "Restore to here" or its undo changed which turns the session shows (R11.2). */
  | { readonly type: "session.reverted"; readonly data: { readonly sessionId: string; readonly revert: Session["revert"] } }
  /** A turn's reviewable changes changed: a checkpoint, a hunk accepted or rejected, a rewind (R1.7). */
  | { readonly type: "mermaide.review"; readonly data: { readonly sessionId: string; readonly turnId: string | null } }
  | {
      readonly type: "turn.tool_call";
      readonly data: {
        readonly sessionId: string;
        readonly turnId: string;
        readonly toolCallId: string;
        readonly name: string;
        readonly status: ToolCallStatus;
      };
    }
  | {
      readonly type: "turn.approval_requested";
      readonly data: {
        readonly sessionId: string;
        readonly turnId: string;
        readonly approvalId: string;
        readonly toolCallId: string;
        readonly name: string;
        readonly args: unknown;
      };
    }
  | {
      readonly type: "turn.notice";
      readonly data: {
        readonly sessionId: string;
        readonly turnId: string;
        readonly kind: NoticeKind;
        readonly message: string;
        readonly attempt: number | null;
        readonly maxRetries: number | null;
        readonly delayMs: number | null;
      };
    }
  /** One model call's normalized usage (R15.1), with the price set that applies to it. */
  | {
      readonly type: "model.usage";
      readonly data: {
        readonly record: unknown;
        readonly priceSnapshotId: string | null;
        /** The telemetry.db row, or null when recording it failed (a `runtime.store_failure` says why). */
        readonly callId: string | null;
        /** The line items and total (see @mermaide/telemetry CostBreakdown). */
        readonly cost: unknown;
      };
    }
  /** The catalog feed changed prices (the price-watch job). */
  | { readonly type: "catalog.price_changed"; readonly data: { readonly changes: readonly { readonly model: string; readonly before: unknown; readonly after: unknown }[] } }
  /** An MCP server's status or tools changed (R6.3): each server's name, state, and tool count. The IDE refetches the list. */
  | { readonly type: "mcp.status"; readonly data: McpStatusEvent }
  /** A spec's phase, a phase's draft, or its staleness analysis changed (R3). The IDE refetches its status. */
  | { readonly type: "mermaide.spec"; readonly data: SpecEvent }
  /** Workspace source may no longer match a Spec Map snapshot. This event carries no file data. */
  | { readonly type: "mermaide.spec.source_changed"; readonly data: Record<string, never> }
  /** A spec task run moved on (task 5.5): a task started, an attempt began, the verifier answered, a task finished, or the run stopped or ended. */
  | { readonly type: "mermaide.task"; readonly data: TaskEvent }
  /** A Bug Fix run moved on (task 5.6): it started, an attempt began, the reproduction (and the suite) ran, or it finished. */
  | { readonly type: "mermaide.bugfix"; readonly data: BugfixEvent }
  /** A bug inside the engine (not an outage). The message is for the log and bug reports. */
  | { readonly type: "runtime.error"; readonly data: { readonly turnId: string | null; readonly message: string } }
  | {
      readonly type: "runtime.store_failure";
      readonly data: {
        readonly turnId: string | null;
        readonly kind: StoreErrorKind;
        readonly code: string;
        readonly message: string;
        readonly action: string;
      };
    };

export type Listener = (event: EventEnvelope) => void;

/**
 * An in-process event bus. Every event gets the next `seq`, and the last `capacity`
 * events are kept so that a reconnecting client can resume (task 1.6 adds replay).
 */
export class EventBus {
  readonly #listeners = new Set<Listener>();
  readonly #buffer: EventEnvelope[] = [];
  readonly #capacity: number;
  readonly #clock: () => number;
  #seq = 0;
  /**
   * Random per bus, so per Core process. `seq` restarts at 1 in a new Core, so SSE ids are
   * `<epoch>-<seq>` and a Last-Event-ID from an earlier Core is recognized instead of replayed against.
   */
  readonly epoch: string;

  constructor(options: { readonly capacity: number; readonly clock: () => number; readonly epoch?: string }) {
    this.#capacity = options.capacity;
    this.#clock = options.clock;
    this.epoch = options.epoch ?? randomBytes(4).toString("hex");
  }

  emit(event: EngineEvent): EventEnvelope {
    const envelope: EventEnvelope = {
      seq: ++this.#seq,
      schemaVersion: EVENT_SCHEMA_VERSION,
      type: event.type,
      at: new Date(this.#clock()).toISOString(),
      data: event.data,
    };
    this.#buffer.push(envelope);
    if (this.#buffer.length > this.#capacity) this.#buffer.shift();
    for (const listener of this.#listeners) listener(envelope);
    return envelope;
  }

  /** Subscribe to new events. Returns the unsubscribe function. */
  subscribe(listener: Listener): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  /** The last `seq` emitted (0 before any event). */
  get lastSeq(): number {
    return this.#seq;
  }

  /** Buffered events with `seq` greater than `after`. */
  since(after: number): EventEnvelope[] {
    return this.#buffer.filter((event) => event.seq > after);
  }

  /** The oldest `seq` still buffered, or undefined when the buffer is empty. */
  get oldestSeq(): number | undefined {
    return this.#buffer[0]?.seq;
  }
}
