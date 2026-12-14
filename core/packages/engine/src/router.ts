import { ModelRoutingState, type HistoryMessage, type RoutingDecision, type SessionId, type TurnId, type Turn } from "@mermaide/protocol";
import { resolveRole, type RoleContext } from "./routing.ts";
import { chooseExpectedModel, type AutoRoutingEstimate } from "./auto-routing.ts";

export interface ModelRoutingPort {
  select(input: { readonly turn: Pick<Turn, "id" | "sessionId" | "step" | "agent" | "model" | "role">; readonly messages: readonly HistoryMessage[]; readonly messageId?: string | null; readonly agentRole?: string | null; readonly prepare?: (model: string) => import("./turn/model.ts").ModelRequest }, signal: AbortSignal): Promise<string>;
  decisions(turnId: string): readonly RoutingDecision[];
  review(input: { readonly sessionId: SessionId; readonly turnId: TurnId; readonly decision: "accepted" | "rejected" }): void;
  current?(sessionId: SessionId): string | null;
  preflight?(request: import("./turn/model.ts").ModelRequest, signal: AbortSignal): Promise<void>;
}

export interface RoutingPersistence {
  load(key: string): unknown | undefined;
  save(key: string, state: unknown, decision?: RoutingDecision): void;
  decisions(turnId: string): readonly RoutingDecision[];
}
export interface RouterInput extends RoleContext {
  readonly key: string;
  readonly sessionId: SessionId;
  readonly turnId: TurnId;
  readonly step: number;
  readonly kind?: ModelRoutingState["kind"];
  readonly pinnedModel?: string | null;
  readonly limits?: Partial<ModelRoutingState["limits"]>;
  readonly inputTokens?: number;
  readonly expectedOutputTokens?: number;
  readonly completed?: readonly string[];
  /** Advisory escalation is admitted only by the existing checkpoint and pin rules. */
  readonly escalationHint?: boolean;
  readonly isCurrent?: () => boolean;
  readonly auto?: { readonly enabled: boolean; readonly taskClass: string; readonly cacheAware: boolean };
}
interface Feedback { readonly id: string; readonly model?: string }
type Trigger = NonNullable<ModelRoutingState["pending"]>;

/** Deterministic P0 routing. Provider execution and retry remain with the model clients. */
export interface RouterOptions {
    readonly available: (model: string, context: { readonly sessionId: SessionId }) => Promise<boolean>;
    readonly store?: RoutingPersistence;
    readonly estimate?: (model: string, input: { readonly inputTokens: number; readonly expectedOutputTokens: number }) => number | null;
    readonly clock?: () => number;
    readonly rateLimited?: (model: string) => boolean;
    readonly autoCandidates?: (taskClass: string) => readonly string[];
    readonly autoEstimate?: (model: string, context: { readonly inputTokens: number; readonly expectedOutputTokens: number; readonly lastModel: string | null; readonly taskClass: string; readonly cacheAware: boolean; readonly sessionId: SessionId; readonly turnId: TurnId; readonly step: number }) => AutoRoutingEstimate;
}

export class Router {
  readonly #options: RouterOptions;
  readonly #states = new Map<string, ModelRoutingState>();
  readonly #decisions = new Map<string, RoutingDecision[]>();
  readonly #selecting = new Map<string, Promise<unknown>>();
  constructor(options: RouterOptions) { this.#options = options; }

  state(key: string): ModelRoutingState | undefined {
    const cached = this.#states.get(key);
    if (cached && !this.#options.store) return structuredClone(cached);
    const value = this.#options.store?.load(key);
    if (value === undefined) return undefined;
    const state = ModelRoutingState.parse(value);
    if (state.key !== key) throw new Error("Routing state belongs to another scope.");
    this.#states.set(key, state);
    return structuredClone(state);
  }
  decisions(turnId: string): readonly RoutingDecision[] { return this.#options.store?.decisions(turnId) ?? structuredClone(this.#decisions.get(turnId) ?? []); }

  async select(input: RouterInput, signal?: AbortSignal): Promise<RoutingDecision> {
    const prior = this.#selecting.get(input.key);
    const next = (async () => { await prior?.catch(() => undefined); signal?.throwIfAborted(); return this.#select(input, signal); })();
    this.#selecting.set(input.key, next);
    try { return await next; }
    finally { if (this.#selecting.get(input.key) === next) this.#selecting.delete(input.key); }
  }

  async #select(input: RouterInput, signal?: AbortSignal): Promise<RoutingDecision> {
    const initial = this.state(input.key), resolved = resolveRole(input).role;
    const boundary = initial?.kind === "turn" && initial.turnId !== input.turnId;
    const role = boundary ? resolved : initial?.role ?? resolved;
    const trusted = input.auto?.enabled ? this.#options.autoCandidates?.(input.auto.taskClass) ?? [] : [];
    const ids = [...new Set([...(input.pinnedModel ? [input.pinnedModel] : []), ...(initial ? [initial.model] : []), ...(input.roles[role] ?? []), ...(input.roles.escalation ?? []), ...trusted])];
    const availability = new Map<string, boolean>();
    for (const id of ids) { signal?.throwIfAborted(); availability.set(id, await this.#options.available(id, { sessionId: input.sessionId })); signal?.throwIfAborted(); }
    if (input.isCurrent?.() === false) throw new Error("Routing context changed during selection.");
    const limited = new Map(ids.map(id => { try { return [id, this.#options.rateLimited?.(id) === true] as const; } catch { return [id, false] as const; } }));
    const preferred = (models: readonly string[]) => [...models.filter(id => !limited.get(id)), ...models.filter(id => limited.get(id))].filter(id => availability.get(id));
    const state = this.state(input.key) ?? this.#newState(input.key, input.sessionId, role, input.pinnedModel ?? preferred(input.roles[role] ?? [])[0] ?? "", Boolean(input.pinnedModel), input.kind ?? "turn");
    if (state.sessionId !== input.sessionId) throw new Error("Routing state belongs to another session.");
    state.limits = { ...state.limits, ...input.limits };
    let reason = initial ? "task-pin" : "role-first";
    const firstRole = (input.roles[role] ?? []).find(id => availability.get(id));
    if (!initial && !state.pinned && firstRole && state.model !== firstRole && limited.get(firstRole)) reason = "rate-limit-avoid";
    const configuredChain = [...new Set([...(input.roles[role] ?? []), ...(input.roles.escalation ?? [])])];
    if (boundary) {
      state.checkpoint = true;
      state.files = []; state.edits = {}; state.completed = [...(input.completed ?? [])];
    }
    const changedChain = state.configuredChain.length > 0 && JSON.stringify(state.configuredChain) !== JSON.stringify(configuredChain);
    if (boundary && state.pinned && input.pinnedModel === null || state.checkpoint && !state.pinned && (state.role !== role || changedChain)) {
      state.role = role; state.pinned = false; state.model = preferred(input.roles[role] ?? [])[0] ?? "";
      state.failures = 0; state.edits = {}; state.pending = null; reason = "role-first";
    }
    if (input.pinnedModel) {
      if (input.pinnedModel !== state.model) {
        if (!state.checkpoint) throw new Error("A model pin can change only at a clean checkpoint.");
        state.model = input.pinnedModel; state.failures = 0; state.edits = {}; state.pending = null;
      }
      state.pinned = true;
    }
    if (state.checkpoint || !initial) state.configuredChain = configuredChain;
    if (state.pinned) reason = "pinned";
    else if ((state.pending || input.escalationHint && initial && !boundary) && state.checkpoint) {
      const chain = [...new Set([...(input.roles[state.role] ?? []), ...(input.roles.escalation ?? [])])];
      const index = chain.indexOf(state.model);
      const stronger = preferred(index < 0 ? chain : chain.slice(index + 1))[0];
      if (stronger) { state.model = stronger; reason = "escalation:" + (state.pending ?? "decision-hint"); state.pending = null; state.failures = 0; state.edits = {}; }
    }
    if (!availability.get(state.model)) {
      if (initial && !state.pinned && state.checkpoint) {
        const replacement = preferred(input.roles[state.role] ?? [])[0];
        if (replacement) { state.model = replacement; reason = "fallback:unavailable"; state.failures = 0; state.edits = {}; }
      }
      if (!availability.get(state.model)) throw new Error("The pinned or selected model is unavailable: " + (state.model || state.role));
    }
    if (!state.pinned && state.checkpoint && !state.pending && !reason.startsWith("escalation:") && limited.get(state.model)) {
      const replacement = preferred(input.roles[state.role] ?? []).find(id => !limited.get(id));
      if (replacement) { state.model = replacement; state.failures = 0; state.edits = {}; reason = "rate-limit-avoid"; }
    }
    const evaluations = new Map<string, AutoRoutingEstimate>();
    if (input.auto?.enabled && this.#options.autoEstimate && input.inputTokens !== undefined && input.expectedOutputTokens !== undefined) {
      state.auto = { taskClass: input.auto.taskClass, cacheAware: input.auto.cacheAware };
      for (const model of ids) evaluations.set(model, this.#options.autoEstimate(model, { inputTokens: input.inputTokens, expectedOutputTokens: input.expectedOutputTokens, lastModel: initial?.model ?? null, taskClass: input.auto.taskClass, cacheAware: input.auto.cacheAware, sessionId: input.sessionId, turnId: input.turnId, step: input.step }));
      if (!state.pinned && state.checkpoint && !state.pending && !reason.startsWith("escalation:")) {
        const firstConfigured = (input.roles[state.role] ?? []).find(model => availability.get(model));
        const baseCold = firstConfigured ? evaluations.get(firstConfigured)?.coldCost : null;
        const cheaperTrusted = trusted.filter(model => { const cost = evaluations.get(model)?.coldCost; return cost !== undefined && cost !== null && baseCold !== undefined && baseCold !== null && cost < baseCold; });
        const allCandidates = [...new Set([...(input.roles[state.role] ?? []), ...cheaperTrusted])].filter(model => availability.get(model)).map(model => ({ model, ...evaluations.get(model)! }));
        const healthy = allCandidates.filter(candidate => !limited.get(candidate.model)), candidates = healthy.length ? healthy : allCandidates;
        const rateAvoided = !candidates.some(candidate => candidate.model === state.model) && limited.get(state.model);
        if (!candidates.some(candidate => candidate.model === state.model)) state.model = candidates[0]?.model ?? state.model;
        const chosen = chooseExpectedModel(state.model, candidates, input.auto.cacheAware);
        if (chosen.model !== state.model) { state.model = chosen.model; state.failures = 0; state.edits = {}; }
        if (reason !== "rate-limit-avoid") reason = rateAvoided ? "rate-limit-avoid" : chosen.reason;
      }
    } else delete state.auto;
    const roleChain = input.roles[state.role] ?? [];
    const fallbackIds = roleChain.includes(state.model) ? roleChain : input.roles.escalation?.includes(state.model) ? input.roles.escalation : state.auto && trusted.includes(state.model) ? [state.model, ...roleChain] : [state.model];
    const fallbackIndex = fallbackIds.indexOf(state.model);
    // Headroom changes preference, not availability. Retain only earlier models displaced
    // by that preference; ordinary auto selection and escalation keep their existing bounds.
    const displaced = !reason.startsWith("escalation:") && !state.pending && !state.pinned
      ? fallbackIds.slice(0, Math.max(0, fallbackIndex)).filter(id => reason === "rate-limit-avoid" ? limited.get(id) : initial?.usable.includes(id)) : [];
    state.usable = [...new Set([state.model, ...preferred([...fallbackIds.slice(Math.max(0, fallbackIndex + 1)), ...displaced])])].filter((id) => availability.get(id));
    state.turnId = input.turnId; state.step = input.step;
    state.inputTokens = input.inputTokens ?? null; state.expectedOutputTokens = input.expectedOutputTokens ?? null;
    return this.#decision(state, reason, ids.map((model) => ({ model, available: availability.get(model) === true, ...(limited.get(model) ? { rateLimited: true } : {}), estimatedCost: evaluations.get(model)?.cost ?? this.#estimate(model, state), ...(evaluations.has(model) ? { expectedSuccess: evaluations.get(model)!.success, cliff: evaluations.get(model)!.cliff, coldCost: evaluations.get(model)!.coldCost } : {}) })), evaluations.get(state.model));
  }

  bind(input: { readonly key: string; readonly sessionId: SessionId; readonly role: string; readonly model: string; readonly pinned: boolean; readonly kind: "task" | "subagent"; readonly id: string }): void {
    let state = this.state(input.key);
    if (state?.seen["start:" + input.id]) return;
    if (!state || state.kind !== input.kind || state.role !== input.role || input.pinned && (state.model !== input.model || !state.pinned)) {
      const sequence = state?.sequence ?? 0;
      state = this.#newState(input.key, input.sessionId, input.role, input.model, input.pinned, input.kind);
      state.sequence = sequence;
    }
    if (state.sessionId !== input.sessionId) throw new Error("Routing state belongs to another session.");
    state.seen["start:" + input.id] = true; state.checkpoint = true;
    this.#save(state);
  }

  emitted(key: string): void { const state = this.state(key); if (state?.checkpoint) { state.checkpoint = false; this.#save(state); } }
  checkpoint(key: string, event: Feedback & { readonly kind: "accepted" | "verified" | "start" }): void {
    const state = this.#feedback(key, "checkpoint:" + event.id, event.model); if (!state) return;
    state.checkpoint = true; this.#save(state);
  }
  verification(key: string, event: Feedback & { readonly passed: boolean }): void {
    const state = this.#feedback(key, "verification:" + event.id, event.model); if (!state) return;
    if (event.passed) { state.failures = 0; state.edits = {}; state.checkpoint = true; }
    else { state.checkpoint = false; state.failures++; }
    if (!event.passed && state.failures >= state.limits.escalateAfterFailures) this.#request(state, "verification");
    else this.#save(state);
  }
  edited(key: string, event: Feedback & { readonly files: readonly string[] }): void {
    const state = this.#feedback(key, "edit:" + event.id, event.model); if (!state) return;
    const before = state.files.length;
    for (const file of new Set(event.files)) { if (!state.files.includes(file)) state.files.push(file); state.edits = Object.fromEntries([...Object.entries(state.edits), [file, (Object.hasOwn(state.edits, file) ? state.edits[file]! : 0) + 1]]); }
    if (event.files.length > 0) state.checkpoint = false;
    if (Object.values(state.edits).some((count) => count > 3)) this.#request(state, "repeated-edits");
    else if (before <= state.limits.maxFilesBeforeEscalate && state.files.length > state.limits.maxFilesBeforeEscalate) this.#request(state, "file-growth");
    else this.#save(state);
  }
  todos(key: string, event: Feedback & { readonly completed: readonly string[] }): void {
    const state = this.#feedback(key, "todos:" + event.id, event.model); if (!state) return;
    const fresh = event.completed.filter((id) => !state.completed.includes(id));
    if (fresh.length > 0) state.edits = {};
    state.completed = [...new Set(event.completed)];
    this.#save(state);
  }

  fallbackChain(key: string): readonly string[] {
    const state = this.state(key); if (!state) return [];
    if (state.pinned || !state.checkpoint) return [state.model];
    const index = state.usable.indexOf(state.model);
    return [state.model, ...state.usable.slice(index + 1)];
  }
  fallback(key: string, to: string, reason: string): RoutingDecision {
    const state = this.state(key);
    if (!state || !state.checkpoint || state.pinned || !state.usable.includes(to)) throw new Error("A model fallback needs a clean checkpoint and a usable destination.");
    state.model = to; state.failures = 0; state.edits = {};
    return this.#decision(state, reason, state.usable.map((model) => ({ model, available: true, estimatedCost: this.#estimate(model, state) })));
  }
  estimate(key: string, decision: RoutingDecision, input: { readonly inputTokens: number; readonly expectedOutputTokens: number }): void {
    const state = this.state(key); if (!state) return;
    state.inputTokens = input.inputTokens; state.expectedOutputTokens = input.expectedOutputTokens;
    this.#save(state, { ...decision, estimatedCost: this.#estimate(decision.model, state), alternatives: decision.alternatives.map((item) => ({ ...item, estimatedCost: this.#estimate(item.model, state) })) });
  }

  #newState(key: string, sessionId: SessionId, role: string, model: string, pinned: boolean, kind: ModelRoutingState["kind"]): ModelRoutingState {
    return { key, sessionId, kind, role, model, pinned, checkpoint: true, pending: null, failures: 0, edits: {}, files: [], completed: [], seen: {}, usable: [], configuredChain: [], limits: { escalateAfterFailures: 2, maxFilesBeforeEscalate: 5 }, sequence: 0, turnId: null, step: 0, inputTokens: null, expectedOutputTokens: null };
  }
  #feedback(key: string, id: string, model?: string): ModelRoutingState | undefined {
    const state = this.state(key); if (!state || state.seen[id]) return undefined;
    state.seen[id] = true;
    if (model !== undefined && state.model !== model) { this.#save(state); return undefined; }
    return state;
  }
  #request(state: ModelRoutingState, trigger: Trigger): void {
    if (!state.pending) { state.pending = trigger; if (state.turnId) { this.#decision(state, "escalation-pending:" + trigger, []); return; } }
    this.#save(state);
  }
  #estimate(model: string, state: ModelRoutingState): number | null {
    if (state.inputTokens === null || state.expectedOutputTokens === null) return null;
    if (state.auto && state.turnId && this.#options.autoEstimate) return this.#options.autoEstimate(model, { inputTokens: state.inputTokens, expectedOutputTokens: state.expectedOutputTokens, lastModel: state.model, taskClass: state.auto.taskClass, cacheAware: state.auto.cacheAware, sessionId: state.sessionId, turnId: state.turnId, step: state.step }).cost;
    const value = this.#options.estimate?.(model, { inputTokens: state.inputTokens, expectedOutputTokens: state.expectedOutputTokens });
    return value !== undefined && value !== null && Number.isFinite(value) && value >= 0 ? value : null;
  }
  #decision(state: ModelRoutingState, reason: string, alternatives: RoutingDecision["alternatives"], evaluated?: AutoRoutingEstimate): RoutingDecision {
    if (!state.turnId) throw new Error("A routing decision needs a turn.");
    state.sequence++;
    const decision: RoutingDecision = { id: state.key + "#" + state.sequence, sessionId: state.sessionId, turnId: state.turnId, step: state.step, model: state.model, role: state.role, reason, estimatedCost: evaluated ? evaluated.cost : this.#estimate(state.model, state), alternatives, ...(state.auto ? { taskClass: state.auto.taskClass, ...(evaluated ? { expectedSuccess: evaluated.success } : {}) } : {}), at: new Date((this.#options.clock ?? Date.now)()).toISOString() };
    this.#save(state, decision); return decision;
  }
  #save(state: ModelRoutingState, decision?: RoutingDecision): void {
    this.#options.store?.save(state.key, state, decision);
    this.#states.set(state.key, structuredClone(state));
    if (decision && !this.#options.store) {
      const list = this.#decisions.get(decision.turnId) ?? [], index = list.findIndex((item) => item.id === decision.id);
      if (index < 0) list.push(structuredClone(decision)); else list[index] = structuredClone(decision);
      this.#decisions.set(decision.turnId, list);
    }
  }
}
