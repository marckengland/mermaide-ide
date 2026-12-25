import { redactDecisionSource } from "./advice.ts";
import { createHash, randomBytes } from "node:crypto";
import { DecisionMode, DecisionRequest, DecisionTemperatureFit } from "@mermaide/protocol";
import { decisionPoint } from "./registry.ts";
import { normalizeAnswers } from "./normalize.ts";
import { restrictGoal, restrictPermission } from "./safety.ts";
import type { DecisionAnswer, DecisionBackend, DecisionContext, DecisionLog, DecisionReason, DecisionResult, DecisionSettings, DecisionValue, ProbabilityEvidence } from "./types.ts";

export type { DecisionContext, DecisionLog, DecisionResult, DecisionBackend, DecisionSettings } from "./types.ts";

const hash = (text: string) => createHash("sha256").update(text).digest("hex");
const turnKey = (context: Pick<DecisionContext, "workspaceHash" | "sessionId" | "turnId">) => JSON.stringify([context.workspaceHash, context.sessionId, context.turnId]);
const TIMEOUT = Symbol("decision-timeout");
interface Prediction {
  readonly answers: Readonly<Record<string, DecisionAnswer>> | null;
  readonly provenance: Readonly<Record<string, ProbabilityEvidence>>;
  readonly model: string | null;
  readonly reason: DecisionReason | null;
  readonly latencyMs: number;
}
interface TurnCache { readonly controller: AbortController; readonly predictions: Map<string, Promise<Prediction>>; readonly cleanup?: () => void }
export interface DecisionServiceOptions {
  readonly settings: (point: DecisionRequest["point"]) => DecisionSettings | undefined;
  readonly backend: (context: DecisionContext) => DecisionBackend;
  readonly redact: (text: string) => string;
  /** Synchronous durable append: a failure cannot return an actionable prediction. */
  readonly record: (row: DecisionLog) => void;
  readonly reject?: (id: string, reason: "cancelled" | "local_only") => void;
  readonly calibrate?: (input: {
    readonly point: DecisionRequest["point"]; readonly backend: string; readonly model: string; readonly backendIdentity: string;
    readonly questionId: string; readonly schemaHash: string; readonly source: ProbabilityEvidence["source"];
    readonly probabilities: Readonly<Record<string, number>>;
  }) => (DecisionTemperatureFit & { readonly probabilities: Readonly<Record<string, number>> }) | null;
}

export class DecisionService {
  readonly #options: DecisionServiceOptions;
  readonly #turns = new Map<string, TurnCache>();
  readonly #closing = new AbortController();
  readonly #scopeIds = new WeakMap<AbortSignal, number>();
  #nextScope = 0;
  constructor(options: DecisionServiceOptions) { this.#options = options; }

  #cacheKey(context: DecisionContext): string {
    if (!context.cacheScope) return turnKey(context);
    let id = this.#scopeIds.get(context.cacheScope);
    if (id === undefined) { id = ++this.#nextScope; this.#scopeIds.set(context.cacheScope, id); }
    return JSON.stringify([turnKey(context), id]);
  }

  #redact(value: unknown): unknown { return redactDecisionSource(value, this.#options.redact); }

  async #predict(request: DecisionRequest, context: DecisionContext, backend: DecisionBackend, timeoutMs: number, turn: AbortSignal, currentReason: () => "cancelled" | "local_only" | null): Promise<Prediction> {
    const start = performance.now(), controller = new AbortController();
    const outer = AbortSignal.any([context.signal, turn, this.#closing.signal]);
    const cancel = () => controller.abort();
    outer.addEventListener("abort", cancel, { once: true });
    if (outer.aborted) controller.abort();
    const timer = setTimeout(() => controller.abort(TIMEOUT), timeoutMs);
    let onAbort!: () => void;
    const aborted = new Promise<Prediction>(resolve => {
      onAbort = () => resolve({ answers: null, provenance: {}, model: null, reason: controller.signal.reason === TIMEOUT ? "timeout" : "cancelled", latencyMs: Math.round(performance.now() - start) });
      controller.signal.addEventListener("abort", onAbort, { once: true });
      if (controller.signal.aborted) onAbort();
    });
    try {
      const pending = Promise.resolve().then(async (): Promise<Prediction> => {
        if (controller.signal.aborted) return aborted;
        const stale = currentReason();
        if (stale) return { answers: null, provenance: {}, model: null, reason: stale, latencyMs: Math.round(performance.now() - start) };
        let reply: Awaited<ReturnType<DecisionBackend["run"]>>;
        let rejected: "cancelled" | "local_only" | null = null;
        const beforeDispatch = () => {
          controller.signal.throwIfAborted();
          rejected = currentReason();
          if (rejected) throw new Error("The decision context changed before dispatch");
        };
        const { sessionId, turnId, modelOperation } = context;
        try { reply = await backend.run(request, { sessionId, turnId, signal: controller.signal, beforeDispatch, ...(modelOperation === undefined ? {} : { modelOperation }) }); }
        catch { return { answers: null, provenance: {}, model: null, reason: rejected ?? "error", latencyMs: Math.round(performance.now() - start) }; }
        if (controller.signal.aborted) return aborted;
        try {
          if (typeof reply.model !== "string" || !reply.model || reply.model.length > 200) throw new Error("Missing decision model identity");
          const answers = normalizeAnswers(request.questions, reply.response);
          const provenance: Record<string, ProbabilityEvidence> = {};
          for (const key of Object.keys(answers)) {
            const source = reply.sources?.[key] ?? "stated";
            if (source !== "stated" && source !== "token-logprobs" && source !== "backend") throw new Error("Unknown probability source");
            provenance[key] = { source, calibration: "uncalibrated" };
          }
          return { answers, provenance, model: this.#options.redact(reply.model), reason: null, latencyMs: Math.round(performance.now() - start) };
        } catch { return { answers: null, provenance: {}, model: null, reason: "invalid", latencyMs: Math.round(performance.now() - start) }; }
      });
      return await Promise.race([pending, aborted]);
    } finally {
      clearTimeout(timer);
      outer.removeEventListener("abort", cancel);
      controller.signal.removeEventListener("abort", onAbort);
    }
  }

  async decide(raw: DecisionRequest, context: DecisionContext): Promise<DecisionResult> {
    const point = decisionPoint(raw.point), start = performance.now();
    const fallback = Object.fromEntries(Object.entries(context.fallback).map(([key, value]) => [key, raw.point === "goal_met" ? restrictGoal(value, context.verificationPassed === true) : value]));
    let mode: DecisionMode = "off", reason: DecisionReason | null = null;
    let settingsIdentity: string | undefined, settingsKnown = false;
    const settingsKey = (setting: DecisionSettings | undefined) => JSON.stringify([setting?.mode ?? "off", setting?.revision ?? 0, setting?.timeoutMs ?? point.timeoutMs]);
    const currentReason = (): "cancelled" | "local_only" | null => {
      if (context.cacheScope?.aborted) return "cancelled";
      const current = context.isCurrent?.();
      if (current === "local_only") return current;
      if (current === false || current === "cancelled") return "cancelled";
      if (settingsIdentity !== undefined) {
        try {
          if (settingsIdentity !== settingsKey(this.#options.settings(raw.point))) { settingsKnown = false; return "cancelled"; }
        } catch (error) { settingsKnown = false; throw error; }
      }
      return null;
    };
    let safe: DecisionRequest | null = null, state = "[Unavailable]", stateHash = hash(state), schemaHash = hash("unavailable");
    let prediction: Prediction = { answers: null, provenance: {}, model: null, reason: null, latencyMs: 0 };
    let backendId = "builtin", backendIdentity: string | undefined, cached = false;
    let admittedSignal: AbortSignal | undefined;
    try {
      const setting = this.#options.settings(raw.point);
      settingsIdentity = settingsKey(setting);
      mode = DecisionMode.parse(setting?.mode ?? "off");
      if (point.shadowOnly && mode === "on") mode = "shadow";
      const revision = setting?.revision ?? 0;
      const configuredTimeout = setting?.timeoutMs ?? point.timeoutMs;
      if (!Number.isSafeInteger(revision) || revision < 0 || !Number.isFinite(configuredTimeout) || configuredTimeout < 1) throw new Error("Invalid decision settings");
      const timeoutMs = Math.min(10_000, Math.floor(configuredTimeout));
      settingsKnown = true;
      const request = DecisionRequest.parse(raw);
      const serialized = JSON.stringify(request);
      if (serialized.length > 64_000 || JSON.stringify(request.state).length > point.stateCap) throw new Error("Decision state exceeds its cap");
      safe = DecisionRequest.parse(this.#redact(JSON.parse(serialized) as unknown));
      if (JSON.stringify(safe).length > 64_000 || JSON.stringify(safe.state).length > point.stateCap) { safe = null; throw new Error("Redacted decision state exceeds its cap"); }
      // Do not dispatch a request whose redaction changes question or outcome identities.
      if (JSON.stringify(Object.keys(safe.questions)) !== JSON.stringify(Object.keys(request.questions))) throw new Error("Question identities contain a secret");
      for (const [key, question] of Object.entries(request.questions)) {
        const clean = safe.questions[key]!;
        if (question.type === "choice" && (clean.type !== "choice" || JSON.stringify(Object.keys(question.criteria)) !== JSON.stringify(Object.keys(clean.criteria)))) throw new Error("Choice identities contain a secret");
      }
      state = JSON.stringify(safe.state); stateHash = hash(state); schemaHash = hash(JSON.stringify([safe.point, safe.questions]));
      // Off is entirely synchronous and dispatches nothing. The receipt path
      // below still checks current settings and sources immediately before recording.
      const stale = mode === "off" ? null : currentReason();
      if (context.signal.aborted || this.#closing.signal.aborted) reason = "cancelled";
      else if (stale) reason = stale;
      else if (mode === "off") reason = "off";
      else {
        const backend = this.#options.backend(context);
        backendId = backend.id; backendIdentity = hash(backend.identity);
        if (context.localOnly && !backend.local) reason = "local_only";
        else {
          const key = this.#cacheKey(context);
          let turn = this.#turns.get(key);
          if (!turn && this.#turns.size < 128 && !context.cacheScope?.aborted) {
            const scope = context.cacheScope;
            const dispose = () => { this.#turns.get(key)?.controller.abort(); this.#turns.delete(key); scope?.removeEventListener("abort", dispose); };
            turn = { controller: new AbortController(), predictions: new Map(), cleanup: () => scope?.removeEventListener("abort", dispose) };
            this.#turns.set(key, turn);
            scope?.addEventListener("abort", dispose, { once: true });
          }
          admittedSignal = turn?.controller.signal;
          const identity = hash(JSON.stringify([raw.point, stateHash, schemaHash, mode, revision, timeoutMs, backend.id, backend.identity, backend.local, context.localOnly, context.eligible, context.scoreRanges]));
          const existing = turn?.predictions.get(identity);
          if (existing) { cached = true; prediction = await existing; }
          else if (!turn || turn.predictions.size >= 64) reason = "capacity";
          else {
            const pending = this.#predict(safe, context, backend, timeoutMs, turn.controller.signal, currentReason);
            turn.predictions.set(identity, pending);
            prediction = await pending;
          }
          reason ??= prediction.reason;
        }
      }
    } catch { reason = "invalid"; }

    if (prediction.answers && prediction.model && safe && backendIdentity && this.#options.calibrate && reason === null) {
      try {
        const answers = { ...prediction.answers }, provenance = { ...prediction.provenance };
        for (const [questionId, answer] of Object.entries(prediction.answers)) {
          const source = prediction.provenance[questionId]!.source;
          const fitted = this.#options.calibrate({ point: raw.point, backend: backendId, model: prediction.model, backendIdentity, questionId, schemaHash, source, probabilities: answer.probabilities });
          if (!fitted) continue;
          const { probabilities, ...metadata } = fitted;
          const evidence = DecisionTemperatureFit.parse(metadata);
          answers[questionId] = normalizeAnswers({ [questionId]: safe.questions[questionId]! }, { answers: { [questionId]: { type: answer.type, probabilities } } })[questionId]!;
          provenance[questionId] = { source, calibration: "temperature", ...evidence, rawProbabilities: { ...answer.probabilities } };
        }
        prediction = { ...prediction, answers, provenance };
      } catch { reason = "invalid"; }
    }
    const effective: Record<string, DecisionValue> = { ...fallback };
    let acted = false;
    try {
      if (context.signal.aborted || this.#closing.signal.aborted) reason = "cancelled";
      else reason = currentReason() ?? reason;
    } catch { reason = "cancelled"; }
    if (reason === null && mode === "shadow") reason = "shadow";
    let questionReasons: Record<string, DecisionReason | null> | undefined;
    if (reason === null && prediction.answers) {
      const independent = raw.point === "memory_keep";
      if (independent) questionReasons = Object.create(null) as Record<string, DecisionReason | null>;
      const accepted: [string, DecisionValue][] = [];
      let rejected: DecisionReason | null = null;
      for (const [key, answer] of Object.entries(prediction.answers)) {
        const statistic = point.statistic === "positiveProbability" && answer.type === "yesno" ? answer.probabilities.true! : answer.confidence;
        let failure: DecisionReason | null = statistic < point.threshold ? "low_confidence" : null;
        if (!failure && raw.point === "goal_met" && answer.value === true && !restrictGoal(answer.value, context.verificationPassed === true)) failure = "unsafe";
        if (!failure) {
          if (answer.type === "score") {
            const range = context.scoreRanges && Object.hasOwn(context.scoreRanges, key) ? context.scoreRanges[key] : undefined;
            const question = safe?.questions[key];
            if (!range || !Number.isFinite(range.min) || !Number.isFinite(range.max) || range.min > range.max || typeof answer.value !== "number" || answer.value < range.min || answer.value > range.max || question?.type !== "score" || answer.value < 0 || answer.value > question.criteria.length - 1) failure = "unsafe";
          } else {
            const values = Object.hasOwn(context.eligible, key) ? context.eligible[key] : undefined;
            if (!Array.isArray(values) || !values.some(value => value === answer.value)) failure = "unsafe";
          }
        }
        if (questionReasons) questionReasons[key] = failure;
        if (failure) { rejected ??= failure; if (!independent) break; }
        else accepted.push([key, answer.value]);
      }
      if (independent || rejected === null) {
        for (const [key, value] of accepted) effective[key] = value;
        acted = accepted.length > 0;
      }
      reason = acted ? null : rejected;
    }
    let permission = context.permissionFloor;
    if (raw.point === "tool_risk" || raw.point === "injection_flag") {
      permission ??= "deny";
      if (acted) for (const value of Object.values(effective)) permission = restrictPermission(permission, value);
    }
    const id = "dec_" + randomBytes(16).toString("hex");
    const result: DecisionResult = { id, point: raw.point, mode, settingsKnown, prediction: prediction.answers, effective, provenance: prediction.provenance, reason, ...(questionReasons ? { questionReasons } : {}), acted, latencyMs: Math.round(performance.now() - start), cached, ...(permission ? { permission } : {}) };
    try {
      const disclosure = this.#options.redact(point.data);
      const questions: DecisionRequest["questions"] = Object.fromEntries(Object.entries(safe?.questions ?? {}).map(([key, question]) => {
        const instructions = this.#options.redact(point.title);
        if (question.type === "yesno") return [key, { type: "yesno", instructions }];
        if (question.type === "choice") return [key, { type: "choice", instructions, criteria: Object.fromEntries(Object.keys(question.criteria).map(label => [label, null])) }];
        return [key, { type: "score", instructions, criteria: question.criteria.map((_, i) => "Level " + i) }];
      }));
      const storedSchema = Object.keys(questions).length ? hash(JSON.stringify([raw.point, questions])) : hash("unavailable");
      const { settingsKnown: _settingsKnown, ...receipt } = result;
      this.#options.record({ ...receipt, id, workspaceHash: context.workspaceHash, sessionId: context.sessionId, turnId: context.turnId, messageId: context.messageId, atMs: Date.now(), backend: backendId, model: prediction.model, ...(backendIdentity ? { backendIdentity } : {}), inputHash: stateHash, inputSchemaHash: schemaHash, stateHash: hash(disclosure), schemaHash: storedSchema, state: disclosure, questions, fallback: this.#redact(fallback) as Record<string, DecisionValue>, effective: this.#redact(effective) as Record<string, DecisionValue> });
    } catch { return { ...result, id: null, effective: fallback, acted: false, reason: "storage_unavailable", ...(context.permissionFloor ? { permission: context.permissionFloor } : {}) }; }
    if (result.acted && context.capture) {
      const turn = admittedSignal;
      let rejected = false, recorded = false;
      context.capture({
        current: () => {
          try { return rejected || context.signal.aborted || context.cacheScope?.aborted || turn?.aborted || this.#closing.signal.aborted || settingsIdentity !== settingsKey(this.#options.settings(raw.point)) ? "cancelled" : null; }
          catch { return "cancelled"; }
        },
        reject: reason => {
          rejected = true;
          if (recorded) return;
          if (!this.#options.reject) throw new Error("Decision application rejection storage is unavailable");
          this.#options.reject(id, reason);
          recorded = true;
        },
      });
    }
    return result;
  }

  disposeTurn(context: Pick<DecisionContext, "workspaceHash" | "sessionId" | "turnId">): void {
    const key = turnKey(context);
    this.#turns.get(key)?.controller.abort();
    this.#turns.get(key)?.cleanup?.();
    this.#turns.delete(key);
  }
  close(): void { this.#closing.abort(); for (const turn of this.#turns.values()) { turn.controller.abort(); turn.cleanup?.(); } this.#turns.clear(); }
}
