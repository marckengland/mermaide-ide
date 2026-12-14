// Live session notifications; navigation never grants approval or replays work.
import { z } from "zod";
import { AttentionEvent, SessionGoal, SessionId, TurnId, TurnState, type EventEnvelope } from "@mermaide/protocol";

export type NotificationKind = "attention" | "complete";
interface Options {
  readonly enabled: () => boolean;
  readonly focused: () => boolean;
  readonly native: (notice: { readonly kind: NotificationKind; readonly key: string }) => Promise<boolean>;
  readonly information: (kind: NotificationKind) => Promise<boolean>;
  readonly open: (sessionId: SessionId) => Promise<void>;
  readonly now?: () => number;
  readonly goalStatus?: (sessionId: SessionId) => Promise<SessionGoal | null>;
}
const State = z.object({ sessionId: SessionId, turnId: TurnId, from: TurnState.nullable(), to: TurnState });
const terminal = new Set(["completed", "failed", "interrupted"]);
const activeGoal = new Set(["running", "waiting", "evaluating"]);

export class SessionNotifications {
  readonly #options: Options;
  readonly #cards = new Map<string, { sessionId: SessionId; notified: boolean }>();
  readonly #goals = new Map<SessionId, { status: string; turnId: TurnId | null }>();
  readonly #tasks = new Set<Promise<void>>();
  readonly #epochs = new Map<SessionId, number>();
  #since: number;
  #seq = -1;
  #generation = 0;
  #disposed = false;
  constructor(options: Options) { this.#options = options; this.#since = (options.now ?? Date.now)(); }
  reset(): void { this.#since = (this.#options.now ?? Date.now)(); this.#seq = -1; this.#generation++; this.#cards.clear(); this.#goals.clear(); this.#epochs.clear(); }
  dispose(): void { this.#disposed = true; this.reset(); }
  async idle(): Promise<void> { while (this.#tasks.size) await Promise.all([...this.#tasks]); }
  handle(event: EventEnvelope): void {
    if (this.#disposed || !Number.isInteger(event.seq) || event.seq <= this.#seq || !Number.isFinite(Date.parse(event.at)) || Date.parse(event.at) < this.#since) return;
    this.#seq = event.seq;
    if (event.type === "mermaide.attention") {
      const parsed = AttentionEvent.safeParse(event.data); if (!parsed.success) return;
      const card = parsed.data.attention;
      if (card.status !== "pending") { this.#cards.delete(card.id); return; }
      const held = this.#cards.get(card.id) ?? { sessionId: card.sessionId, notified: false }; this.#cards.set(card.id, held);
      if (held.notified) return;
      held.notified = true;
      this.#queue("attention", `attention:${card.id}`, card.sessionId, () => this.#cards.get(card.id) === held);
    } else if (event.type === "turn.state") {
      const parsed = State.safeParse(event.data); if (!parsed.success) return;
      const state = parsed.data;
      if (!terminal.has(state.to)) return;
      if (state.to === "completed" && !activeGoal.has(this.#goals.get(state.sessionId)?.status ?? "")) this.#completed(state.sessionId, state.turnId);
    } else if (event.type === "session.goal") {
      const parsed = SessionGoal.safeParse(event.data); if (!parsed.success) return;
      const goal = parsed.data, before = this.#goals.get(goal.sessionId);
      if (before?.status === goal.status && before.turnId === goal.turnId) return;
      const current = { status: goal.status, turnId: goal.turnId };
      this.#goals.set(goal.sessionId, current);
      if (goal.status === "met" || goal.status === "blocked" || goal.status === "limit") this.#queue(goal.status === "met" ? "complete" : "attention", `goal:${goal.sessionId}:${goal.turnId ?? "none"}:${goal.status}`, goal.sessionId, () => this.#goals.get(goal.sessionId) === current);
    } else if (event.type === "session.ended") {
      const id = SessionId.safeParse(typeof event.data === "object" && event.data !== null && "sessionId" in event.data ? event.data.sessionId : null);
      if (id.success) {
        this.#epochs.set(id.data, (this.#epochs.get(id.data) ?? 0) + 1);
        this.#goals.delete(id.data);
        for (const [key, card] of this.#cards) if (card.sessionId === id.data) this.#cards.delete(key);
      }
    }
  }
  #completed(sessionId: SessionId, turnId: TurnId): void {
    const generation = this.#generation, epoch = this.#epochs.get(sessionId) ?? 0;
    const task = Promise.resolve().then(async () => {
      const goal = await this.#options.goalStatus?.(sessionId);
      if (this.#disposed || generation !== this.#generation || epoch !== (this.#epochs.get(sessionId) ?? 0)) return;
      const current = this.#goals.get(sessionId);
      if (goal && (activeGoal.has(goal.status) || goal.turnId === turnId) ||
          current && (activeGoal.has(current.status) || current.turnId === turnId)) return;
      this.#queue("complete", `turn:${turnId}`, sessionId);
    }).catch(() => undefined);
    this.#tasks.add(task); void task.finally(() => this.#tasks.delete(task));
  }
  #queue(kind: NotificationKind, key: string, sessionId: SessionId, current: () => boolean = () => true): void {
    const generation = this.#generation, epoch = this.#epochs.get(sessionId) ?? 0;
    let opened = false;
    const valid = () => !this.#disposed && generation === this.#generation && epoch === (this.#epochs.get(sessionId) ?? 0) && current();
    const open = async (clicked: boolean) => { if (clicked && !opened && valid()) { opened = true; await this.#options.open(sessionId); } };
    const task = Promise.resolve().then(async () => {
      if (!valid() || !this.#options.enabled() || this.#options.focused()) return;
      await Promise.allSettled([
        Promise.resolve().then(() => valid() && this.#options.enabled() && !this.#options.focused() ? this.#options.native({ kind, key }) : false).then(open),
        Promise.resolve().then(() => valid() && this.#options.enabled() && !this.#options.focused() ? this.#options.information(kind) : false).then(open),
      ]);
    }).catch(() => undefined);
    this.#tasks.add(task); void task.finally(() => this.#tasks.delete(task));
  }
}
