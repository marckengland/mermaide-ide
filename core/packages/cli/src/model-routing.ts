import { createHash } from "node:crypto";
import type { CatalogService } from "@mermaide/catalog";
import { isLoopback, type Egress } from "@mermaide/egress";
import { estimateRequestTokens, ProviderFailure, resolveRole, Router, routingTaskClass, scorecardTrusted, type DecisionAdvisor, type DecisionApplication, type Engine, type ModelClient, type ModelEvent, type ModelRequest, type ModelRoutingPort, type RoutingPersistence } from "@mermaide/engine";
import { SessionId, TurnId, type RoutingDecision, type TodoList } from "@mermaide/protocol";
import { FallbackModelClient, type ModelClientFactory, type UsageRecord } from "@mermaide/providers";
import type { TurnStore, createRoutingScorecardStore } from "@mermaide/storage";
import { cacheReadEstimate, rememberRoutingCache, routingCostEstimate, type RoutingCacheEvidence } from "./routing-cost.ts";

interface RoutingStore extends RoutingPersistence { latest(sessionId: string): RoutingDecision | undefined }
export interface RuntimeRoutingOptions {
  readonly redact?: (text: string) => string;
  readonly decisions?: DecisionAdvisor;
  readonly external?: ModelClient & { select(model: string): Promise<void> };
  readonly catalog: CatalogService;
  readonly factory: ModelClientFactory;
  readonly network: Egress;
  readonly store: RoutingStore;
  readonly turns: TurnStore;
  readonly engine: () => Engine | undefined;
  readonly defaultChain: () => readonly string[];
  readonly agentRole: (agent: string) => string | null;
  readonly scorecard?: ReturnType<typeof createRoutingScorecardStore>;
  readonly clock?: () => number;
  readonly rateLimited?: (model: string) => boolean;
}

/** The adapter owns no retry loop: provider fallback and the turn recovery ladder execute calls. */
export class RuntimeRouting implements ModelClient, ModelRoutingPort {
  readonly #options: RuntimeRoutingOptions;
  readonly router: Router;
  readonly #applications = new Map<string, readonly DecisionApplication[]>();
  readonly #dispatched = new Set<string>();
  readonly #calls = new Map<string, { key: string; decision: RoutingDecision; taskClass: string; auto: boolean; configuration: string }>();
  readonly #previews = new Map<string, (model: string) => ModelRequest>();
  readonly #requestConfigurations = new Map<string, string>();
  readonly #requestStarts = new Map<string, number>();
  readonly #requests = new Map<string, ModelRequest>();
  readonly #cache = new Map<string, { evidence: RoutingCacheEvidence; configuration: string }>();
  readonly #budgetRole = new Map<string, { after: string }>();
  constructor(options: RuntimeRoutingOptions) {
    this.#options = options;
    this.router = new Router({ ...(options.rateLimited ? { rateLimited: options.rateLimited } : {}), store: options.store, available: (model, context) => this.#available(model, context.sessionId), estimate: (model, input) => {
      const rates = options.catalog.catalog.price(model, { inputTokens: input.inputTokens, at: new Date() })?.rates;
      if (!rates || rates.reasoning !== undefined) return null;
      return (rates.input * input.inputTokens + rates.output * input.expectedOutputTokens) / 1_000_000;
    }, autoCandidates: taskClass => options.scorecard?.counts(taskClass).filter(row => scorecardTrusted(row, { minimumSamples: options.catalog.roleSettings().routing.minimumAgreementSamples ?? 20, minimumAgreement: options.catalog.roleSettings().routing.minimumAgreement ?? 0.85 })).map(row => row.model).slice(0, 20) ?? [],
      autoEstimate: (model, context) => {
        const request = this.#previews.get(context.turnId + ":" + context.step)?.(model);
        const rows = options.scorecard?.counts(context.taskClass) ?? [], counts = rows.find(row => row.model === model);
        return routingCostEstimate({ model: options.catalog.catalog.model(model) ?? {}, inputTokens: request ? estimateRequestTokens(request) : context.inputTokens, expectedOutputTokens: context.expectedOutputTokens, cachedInputTokens: request && context.cacheAware && model === context.lastModel ? cacheReadEstimate(request, model, this.#cached(context.sessionId, model), this.#now()) : 0, at: new Date(this.#now()), success: counts?.verified ? (counts.passes + 1) / (counts.verified + 2) : 1 });
      }, ...(options.clock ? { clock: options.clock } : {}) });
  }

  async select(input: Parameters<ModelRoutingPort["select"]>[0], signal: AbortSignal): Promise<string> {
    return this.#select(input, signal, true);
  }

  async #select(input: Parameters<ModelRoutingPort["select"]>[0], signal: AbortSignal, advise: boolean): Promise<string> {
    signal.throwIfAborted();
    if (input.turn.model?.startsWith("external/")) { if (!this.#options.external) throw new Error("External agents are unavailable."); await this.#options.external.select(input.turn.model); return input.turn.model; }
    const refreshed = this.#options.catalog.reloadUser();
    if (!refreshed.ok) throw new ProviderFailure({ class: "invalid_request", retryable: false, message: "Model settings could not be refreshed; no request was sent." });
    const { turn, messages } = input, settings = this.#options.catalog.roleSettings();
    if (turn.role !== undefined && turn.role !== "default" && !settings.roles[turn.role]?.length) throw new ProviderFailure({ class: "invalid_request", retryable: false, message: `The command role ${turn.role} is not configured. Review roles before retrying.` });
    const key = this.#key(turn.sessionId, turn.id);
    let bound = this.router.state(key);
    const budgetRole = this.#budgetRole.get(turn.sessionId);
    if (turn.model) this.#budgetRole.delete(turn.sessionId);
    const useBudgetRole = budgetRole !== undefined && turn.id !== budgetRole.after && turn.step === 1 && bound?.kind === "turn" && !turn.model;
    if (useBudgetRole && !settings.roles.cheap?.length) throw new ProviderFailure({ class: "invalid_request", retryable: false, message: "The queued cheap role is no longer configured. Review roles before retrying." });
    if (bound) {
      for (const id of new Set([bound.turnId, turn.id])) {
        if (id === null) continue;
        for (const call of this.#options.turns.toolCallsForTurn(id)) if ((call.status === "completed" || call.status === "failed") && call.editedFiles.length > 0) this.router.edited(key, { id: call.id, files: call.editedFiles });
      }
    } else if (turn.step > 1) {
      throw new ProviderFailure({ class: "invalid_request", retryable: false, message: "This older turn has no durable model pin. Start a new turn to continue safely." });
    }
    bound = this.router.state(key);
    const todo = this.#options.engine()?.getTodos(turn.sessionId);
    const completed = todo?.ok ? todo.value.items.filter((item) => item.status === "completed").map((item) => item.id) : [];
    const files = messages.flatMap((message) => message.content.flatMap((part) => part.type === "reference" ? part.paths ?? (part.kind === "file" ? [part.source] : []) : []));
    const roles: Readonly<Record<string, readonly string[]>> = { ...settings.roles, default: this.#options.defaultChain() };
    const agentRole = useBudgetRole ? "cheap" : input.agentRole === undefined ? this.#options.agentRole(turn.agent) : input.agentRole;
    const configuration = this.#routingConfiguration();
    const sourceState = JSON.stringify(bound);
    const applications: DecisionApplication[] = [];
    const discard = () => { for (const application of applications) application.reject(application.current() ?? "cancelled"); applications.length = 0; };
    const retry = () => { discard(); return this.#select(input, signal, false); };
    const isCurrent = () => applications.every(application => application.current() === null) && this.#options.catalog.reloadUser().ok && configuration === this.#routingConfiguration() && sourceState === JSON.stringify(this.router.state(key));
    let accepted = false;
    try {
      let advisedRole: string | undefined, difficulty: string | undefined, escalationHint = false;
      const locked = bound && !(bound.kind === "turn" && bound.turnId !== turn.id);
      const advisor = advise && (!turn.model || bound?.kind === "task") && !bound?.pinned ? this.#options.decisions : undefined;
      let dialogue: ReturnType<TurnStore["routingDialogue"]> = null;
      if (advisor) {
        try { dialogue = this.#options.turns.routingDialogue(turn.id); }
        catch { /* Unavailable admitted context leaves routing deterministic. */ }
      }
      if (advisor && dialogue) {
        const redact = this.#options.redact ?? ((text: string) => text);
        const task = redact(dialogue.prompt).slice(0, 6000);
        const recentContext = redact(dialogue.recent.join("\n")).slice(-2000);
        const context = { capture: (application: DecisionApplication) => applications.push(application), isCurrent, sessionId: turn.sessionId, turnId: turn.id, messageId: input.messageId ?? turn.id + ":" + dialogue.ordinal, signal, localOnly: this.#options.network.localOnly || Boolean(bound?.model && this.#localModel(bound.model)) };
        const resolved = resolveRole({ roles, roleGlobs: settings.roleGlobs, agentRole, files });
        if (settings.routing.auto && !locked && turn.role === undefined && !agentRole && resolved.source === "default") {
          const eligible: string[] = [];
          for (const [candidate, chain] of Object.entries(roles).slice(0, 64)) {
            for (const model of chain) { signal.throwIfAborted(); if (await this.#available(model, turn.sessionId)) { eligible.push(candidate); break; } }
            if (!isCurrent()) return retry();
          }
          const result = await advisor({ point: "task_role", state: { task, files: files.slice(0, 40).map(file => redact(file).slice(0, 200)) }, questions: { role: { type: "choice", instructions: "Choose the best eligible role for this task.", criteria: Object.fromEntries(eligible.map(candidate => [candidate, null])) } } }, { ...context, fallback: { role: resolved.role }, eligible: { role: eligible } });
          signal.throwIfAborted();
          if (!isCurrent()) return retry();
          if (result.acted && typeof result.effective.role === "string" && eligible.includes(result.effective.role)) advisedRole = result.effective.role;
        }
        if (settings.routing.auto && !locked) {
          const fallbackClass = routingTaskClass({ role: advisedRole ?? resolved.role, workflow: "vibe", files });
          const fallback = fallbackClass.endsWith(":S") ? "simple" : fallbackClass.endsWith(":L") ? "complex" : "medium";
          const result = await advisor({ point: "task_difficulty", state: { task, recentContext }, questions: { difficulty: { type: "choice", instructions: "Estimate task difficulty.", criteria: { simple: null, medium: null, complex: null } } } }, { ...context, fallback: { difficulty: fallback }, eligible: { difficulty: ["simple", "medium", "complex"] } });
          signal.throwIfAborted();
          if (!isCurrent()) return retry();
          if (result.acted && typeof result.effective.difficulty === "string" && ["simple", "medium", "complex"].includes(result.effective.difficulty)) difficulty = result.effective.difficulty;
        } else if (locked && bound?.checkpoint && bound.turnId === turn.id) {
          const result = await advisor({ point: "escalation_hint", state: { recentTurns: recentContext }, questions: { escalate: { type: "yesno", instructions: "Is the current model stuck or hedging on a design choice?" } } }, { ...context, fallback: { escalate: false }, eligible: { escalate: [true, false] } });
          signal.throwIfAborted();
          if (!isCurrent()) return retry();
          escalationHint = result.acted && result.effective.escalate === true;
        }
      }
      const role = bound && !(bound.kind === "turn" && bound.turnId !== turn.id) ? bound.role : advisedRole ?? resolveRole({ roles, roleGlobs: settings.roleGlobs, agentRole, files }).role;
      const workflow = bound?.kind === "task" ? "task" : this.#options.engine()?.parentOf(turn.sessionId) ? "subagent" : turn.agent === "bugfix" ? "bugfix" : "vibe";
      const fallbackTaskClass = bound?.auto && (bound.kind !== "turn" || bound.turnId === turn.id) ? bound.auto.taskClass : routingTaskClass({ role, workflow, files });
      const taskClass = difficulty ? fallbackTaskClass.replace(/:[SML]$/, ":" + ({ simple: "S", medium: "M", complex: "L" }[difficulty])) : fallbackTaskClass;
      const prepare = input.prepare ?? ((model: string): ModelRequest => ({ sessionId: turn.sessionId, turnId: turn.id, step: turn.step, model, messages, tools: [] }));
      this.#previews.set(turn.id + ":" + turn.step, prepare);
      const estimate = settings.routing.auto ? estimateRequestTokens(prepare(bound?.model ?? roles[role]?.[0] ?? "")) : undefined;
      try {
        const decision = await this.router.select({ key, sessionId: turn.sessionId, turnId: turn.id, step: turn.step, kind: workflow === "subagent" ? "subagent" : "turn", roles, roleGlobs: settings.roleGlobs, agentRole, ...(advisedRole ? { taskRole: advisedRole } : {}), files, completed, escalationHint, isCurrent, pinnedModel: bound?.kind === "task" ? null : turn.model, limits: settings.routing, ...(estimate === undefined ? {} : { inputTokens: estimate, expectedOutputTokens: taskClass.endsWith(":S") ? 1024 : taskClass.endsWith(":L") ? 4096 : 2048 }), auto: { enabled: settings.routing.auto, taskClass, cacheAware: settings.routing.cacheAware } }, signal);
        this.#calls.set(turn.id + ":" + turn.step, { key, decision, taskClass, auto: settings.routing.auto, configuration });
        this.#applications.set(turn.id + ":" + turn.step, applications.slice());
        accepted = true;
        if (useBudgetRole) this.#budgetRole.delete(turn.sessionId);
        return decision.model;
      } catch (error) {
        if (signal.aborted) throw error;
        if (advise && (advisedRole !== undefined || !isCurrent())) return retry();
        throw new ProviderFailure({ class: "invalid_request", retryable: false, message: error instanceof Error ? error.message : "No model is available under the current routing and network policy." });
      }
    } finally { if (!accepted) discard(); }
  }

  async *stream(request: ModelRequest, signal: AbortSignal, beforeDispatch?:()=>void): AsyncIterable<ModelEvent> {
    if (request.model?.startsWith("external/")) { if (!this.#options.external) throw new Error("External agents are unavailable."); yield* this.#options.external.stream(request, signal, beforeDispatch); return; }
    const selected = this.#calls.get(request.turnId + ":" + request.step);
    if (!selected) throw new ProviderFailure({ class: "invalid_request", retryable: false, message: "The model call has no routing decision." });
    try {
      this.#assertApplications(request.turnId + ":" + request.step);
      await this.preflight(request, signal);
      this.#previews.set(request.turnId + ":" + request.step, model => ({ ...request, model }));
      const output = this.#options.catalog.catalog.model(selected.decision.model)?.maxOutput ?? 4096;
      this.router.estimate(selected.key, selected.decision, { inputTokens: estimateRequestTokens(request), expectedOutputTokens: output });
      const runtime = this;
      const clients: { id: string; client: ModelClient }[] = [];
      for (const id of this.router.fallbackChain(selected.key)) {
        signal.throwIfAborted();
        const configuration = this.#modelConfiguration(id);
        const result = await this.#options.factory.client(id);
        if (!result.ok) {
          if (id === this.router.state(selected.key)?.model) throw new ProviderFailure({ class: "auth", retryable: false, message: result.error.message });
          continue;
        }
        clients.push({ id, client: { async *stream(current, active, dispatch) {
          const actual = { ...current, model: id };
          await runtime.preflight(actual, active);
          runtime.#requestConfigurations.set(current.turnId + ":" + current.step, configuration);
          runtime.#requestStarts.set(current.turnId + ":" + current.step, runtime.#now());
          runtime.#requests.set(current.turnId + ":" + current.step, actual);
          const observationId = runtime.#observationId(current.turnId, id, selected.taskClass);
          if (runtime.#options.scorecard && !runtime.#options.scorecard.get(observationId)) runtime.#options.scorecard.observe({ id: observationId, sessionId: current.sessionId, turnId: current.turnId, model: id, taskClass: selected.taskClass, sampled: selected.auto && parseInt(createHash("sha256").update(observationId).digest("hex").slice(0, 8), 16) / 0x1_0000_0000 < (runtime.#options.catalog.roleSettings().routing.reviewSampleRate ?? 0.1), at: new Date(runtime.#now()).toISOString() });
          yield* result.value.stream(actual, active, () => {
            runtime.#assertApplications(current.turnId + ":" + current.step, id);
            active.throwIfAborted();
            dispatch?.();
            runtime.#dispatched.add(current.turnId + ":" + current.step);
          });
        } } });
      }
      if (clients.length === 0) throw new ProviderFailure({ class: "auth", retryable: false, message: "The selected model is unavailable." });
      const client = new FallbackModelClient(clients, (fallback) => {
        selected.decision = this.router.fallback(selected.key, fallback.to, fallback.reason);
      });
      for await (const event of client.stream(request, signal, beforeDispatch)) {
        if (event.type !== "keepalive" && event.type !== "error") this.router.emitted(selected.key);
        yield event;
      }
    } finally {
      const key = request.turnId + ":" + request.step;
      if (!this.#dispatched.has(key)) for (const application of this.#applications.get(key) ?? []) application.reject(application.current() ?? "cancelled");
    }
  }

  async preflight(request: ModelRequest, signal: AbortSignal): Promise<void> {
    signal.throwIfAborted();
    if (!this.#options.catalog.roleSettings().routing.auto || request.model?.startsWith("external/")) return;
    const selected = request.model ?? this.#calls.get(request.turnId + ":" + request.step)?.decision.model;
    const model = selected ? this.#options.catalog.catalog.model(selected) : undefined;
    if (!model) return;
    const input = estimateRequestTokens(request);
    if ((model.cliffs ?? []).some(cliff => input > cliff.aboveInputTokens)) throw new ProviderFailure({ class: "context_window_exceeded", retryable: false, message: "The request still crosses a price cliff after safe compaction. Compact or narrow the context before retrying." });
    if (model.contextWindow !== undefined && input + (request.maxOutputTokens ?? model.maxOutput ?? 4096) > model.contextWindow) throw new ProviderFailure({ class: "context_window_exceeded", retryable: false, message: "The request still exceeds this model's context window after safe compaction." });
  }
  noteUsage(record: Pick<UsageRecord, "sessionId" | "turnId" | "step" | "model" | "cacheRead" | "cacheWrite" | "cacheWrite1h" | "at">): void {
    const request = this.#requests.get(record.turnId + ":" + record.step), at = Date.parse(record.at);
    if (!request || request.sessionId !== record.sessionId || request.model !== record.model || !Number.isFinite(at)) return;
    const key = record.sessionId + ":" + record.model;
    const startedAt = this.#requestStarts.get(record.turnId + ":" + record.step);
    const configuration = this.#requestConfigurations.get(record.turnId + ":" + record.step);
    if (startedAt === undefined || configuration === undefined) return;
    this.#cache.delete(key); this.#cache.set(key, { evidence: rememberRoutingCache(request, record, Math.min(at, startedAt)), configuration });
    if (this.#cache.size > 1000) this.#cache.delete(this.#cache.keys().next().value!);
  }
  #modelConfiguration(model: string): string { return createHash("sha256").update(JSON.stringify({ model: this.#options.catalog.catalog.model(model), provider: this.#options.catalog.catalog.provider(model.slice(0, model.indexOf("/"))) })).digest("hex"); }
  #cached(sessionId: string, model: string): RoutingCacheEvidence | undefined {
    const value = this.#cache.get(sessionId + ":" + model);
    return value?.configuration === this.#modelConfiguration(model) ? value.evidence : undefined;
  }
  #now(): number { return (this.#options.clock ?? Date.now)(); }
  #observationId(turnId: string, model: string, taskClass: string): string { return "routing:" + createHash("sha256").update(JSON.stringify({ turnId, model, taskClass })).digest("hex"); }

  bindTask(input: { readonly sessionId: SessionId; readonly model: string | null; readonly role: string | null; readonly source: string; readonly id: string }): void {
    if (input.model === null) throw new Error("A task needs an available model before routing can be bound.");
    this.router.bind({ key: "session:" + input.sessionId, sessionId: input.sessionId, model: input.model, role: input.role ?? "default", pinned: input.source === "request", kind: "task", id: input.id });
  }

  async queueCheaper(sessionId: SessionId, turnId: TurnId): Promise<string | null> {
    const state = this.router.state(this.#key(sessionId, turnId));
    if (!state || state.kind !== "turn" || state.turnId !== turnId) return "A spec task or subagent run keeps its model until its run boundary.";
    if (state.pinned) return "A pinned model must be changed explicitly before choosing another role.";
    const chain = this.#options.catalog.roleSettings().roles.cheap ?? [];
    let usable = false;
    for (const model of chain) if (await this.#available(model, sessionId)) { usable = true; break; }
    if (!usable) return "Configure an available cheap role before retrying.";
    this.#budgetRole.set(sessionId, { after: turnId });
    return null;
  }
  verified(input: { readonly sessionId: SessionId; readonly turnId: TurnId; readonly passed: boolean }): void {
    const key = this.#key(input.sessionId, input.turnId);
    if (input.passed && this.router.state(key)?.turnId !== input.turnId) return;
    const model = this.decisions(input.turnId).findLast((decision) => !decision.reason.startsWith("escalation-pending:"))?.model;
    for (const row of this.#options.scorecard?.forTurn(input.turnId) ?? []) if (row.sessionId === input.sessionId && row.model === model) this.#options.scorecard!.verification(row.id, { id: "verify:" + row.id, passed: input.passed });
    this.router.verification(key, { id: "verify:" + input.turnId, passed: input.passed, ...(model ? { model } : {}) });
  }
  review(input: Parameters<ModelRoutingPort["review"]>[0]): void {
    const key = this.#key(input.sessionId, input.turnId), model = this.decisions(input.turnId).findLast((decision) => !decision.reason.startsWith("escalation-pending:"))?.model;
    if (input.decision === "rejected") for (const row of this.#options.scorecard?.forTurn(input.turnId) ?? []) if (row.sessionId === input.sessionId && row.model === model) { this.#options.scorecard!.override(row.id); this.#options.scorecard!.verification(row.id, { id: "rejected:" + row.id, passed: false }); }
    if (input.decision === "accepted" && this.router.state(key)?.turnId === input.turnId) this.router.checkpoint(key, { id: "review:" + input.turnId, kind: "accepted", ...(model ? { model } : {}) });
    else if (input.decision === "rejected") this.router.verification(key, { id: "rejected:" + input.turnId, passed: false, ...(model ? { model } : {}) });
  }
  edited(input: { readonly sessionId: string; readonly turnId: string; readonly toolCallId: string }): void {
    const turnId = TurnId.parse(input.turnId), sessionId = SessionId.parse(input.sessionId);
    const call = this.#options.turns.toolCallsForTurn(turnId).find((item) => item.id === input.toolCallId);
    if (call && call.editedFiles.length > 0) this.router.edited(this.#key(sessionId, turnId), { id: call.id, files: call.editedFiles });
  }
  todos(list: TodoList): void {
    const turn = this.#options.engine()?.turns.holdingTurn(list.sessionId);
    if (!turn) return;
    const completed = list.items.filter((item) => item.status === "completed").map((item) => item.id);
    const id = createHash("sha256").update(JSON.stringify({ completed, at: list.updatedAt, turnId: turn.turnId })).digest("hex");
    this.router.todos(this.#key(list.sessionId, turn.turnId), { id, completed });
  }
  decisions(turnId: string): readonly RoutingDecision[] { return this.router.decisions(turnId); }
  current(sessionId: SessionId): string | null { return this.router.state("session:" + sessionId)?.model ?? this.#options.store.latest(sessionId)?.model ?? null; }
  role(turnId: string, step: number): string | undefined { return this.decisions(turnId).findLast((decision) => decision.step === step)?.role; }
  release(turnId: string): void { for (const key of this.#calls.keys()) if (key.startsWith(turnId + ":")) { if (!this.#dispatched.has(key)) for (const application of this.#applications.get(key) ?? []) application.reject(application.current() ?? "cancelled"); this.#applications.delete(key); this.#dispatched.delete(key); this.#calls.delete(key); this.#requests.delete(key); this.#requestStarts.delete(key); this.#requestConfigurations.delete(key); this.#previews.delete(key); } }

  #key(sessionId: SessionId, turnId: TurnId): string {
    return "session:" + sessionId;
  }
  #assertApplications(key: string, transportModel?: string): void {
    const applications = this.#applications.get(key) ?? [];
    if (!applications.length) return;
    const selected = this.#calls.get(key), state = selected ? this.router.state(selected.key) : undefined;
    const owned = state?.turnId === selected?.decision.turnId && state?.model === selected?.decision.model && state?.role === selected?.decision.role && (transportModel === undefined || state?.model === transportModel);
    if (owned && this.#options.catalog.reloadUser().ok && selected?.configuration === this.#routingConfiguration() && !applications.some(application => application.current() !== null)) return;
    if (!this.#dispatched.has(key)) for (const application of applications) application.reject(application.current() ?? "cancelled");
    throw new ProviderFailure({ class: "invalid_request", retryable: false, message: "Decision settings changed before model dispatch. Retry with the current routing settings." });
  }
  #routingConfiguration(): string {
    return JSON.stringify({ settings: this.#options.catalog.roleSettings(), defaults: this.#options.defaultChain(), revision: this.#options.catalog.routingConfig().revision, models: this.#options.catalog.catalog.models(), providers: this.#options.catalog.catalog.providers(), localOnly: this.#options.network.localOnly });
  }
  #localModel(id: string): boolean {
    const provider = this.#options.catalog.catalog.provider(id.slice(0, id.indexOf("/")));
    return this.#options.catalog.catalog.model(id)?.local ?? provider?.local ?? (provider?.sdk === "ollama" || provider?.sdk === "lmstudio" || Boolean(provider?.api && isLoopback(new URL(provider.api).hostname)));
  }
  async #available(id: string, sessionId: SessionId): Promise<boolean> {
    const client = await this.#options.factory.client(id);
    if (!client.ok) return false;
    const { network, catalog } = this.#options;
    if (!network.localOnly) return true;
    const providerId = id.slice(0, id.indexOf("/")), provider = catalog.catalog.provider(providerId);
    if (provider?.api) {
      const endpoint = new URL(provider.api), host = endpoint.host;
      const local = catalog.catalog.model(id)?.local ?? provider.local ?? (provider.sdk === "ollama" || provider.sdk === "lmstudio" || isLoopback(endpoint.hostname));
      if (local && network.allows(endpoint.hostname)) return true;
      network.audit({ host, method: "POST", purpose: `model:${providerId}`, sessionId, status: null, bytesOut: 0, bytesIn: 0, durationMs: 0, outcome: "blocked", error: "Model selection blocked by local-only mode." });
      return false;
    }
    return catalog.catalog.model(id)?.local ?? provider?.local ?? (provider?.sdk === "ollama" || provider?.sdk === "lmstudio");
  }
}
