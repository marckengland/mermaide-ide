import { createHash } from "node:crypto";
import { migrate, openDatabase, type Db } from "@mermaide/storage";
import { DecisionFeedback, DecisionFeedbackRequest, DecisionId, DecisionListQuery, DecisionMetrics, DecisionPointId, DecisionRecord, DecisionSetting, DecisionTemperatureFit, PutDecisionSettingRequest, type DecisionPage, type DecisionWithFeedback } from "@mermaide/protocol";
import { z } from "zod";
import { telemetryMigrations } from "./migrations.ts";
import { fitTemperature, type CalibrationSample } from "./decision-calibration.ts";

const calibrationKey = z.object({ point: DecisionPointId, backend: z.string().min(1).max(200), model: z.string().min(1).max(200), backendIdentity: z.string().regex(/^[0-9a-f]{64}$/), source: z.enum(["stated", "token-logprobs", "backend"]), questionId: z.string().min(1).max(200), schemaHash: z.string().regex(/^[0-9a-f]{64}$/) }).strict();
const temperatureFit = DecisionTemperatureFit;

const digest = (text: string) => createHash("sha256").update(text).digest("hex");
const count = z.number().int().nonnegative();
const feedbackInput = DecisionFeedbackRequest.extend({ id: DecisionId, source: z.enum(["user", "outcome"]).optional() });
const cursorSchema = z.object({ atMs: z.number().int().nonnegative(), id: DecisionId }).strict();
export class DecisionStoreError extends Error {
  readonly kind: "invalid_input" | "not_found" | "conflict";
  constructor(kind: DecisionStoreError["kind"], message: string) { super(message); this.kind = kind; }
}

export function openDecisionStore(path: string, options: { readonly workspaceHash: string; readonly clock?: () => number }): DecisionStore {
  const db = openDatabase(path);
  try { migrate(db, telemetryMigrations); return new DecisionStore(db, options.workspaceHash, options.clock ?? Date.now); }
  catch (error) { db.close(); throw error; }
}

export class DecisionStore {
  readonly #db: Db;
  readonly #workspace: string;
  readonly #clock: () => number;
  constructor(db: Db, workspaceHash: string, clock: () => number) {
    this.#db = db; this.#workspace = z.string().min(1).max(200).parse(workspaceHash); this.#clock = clock;
  }

  get workspaceHash(): string { return this.#workspace; }

  settings(): z.infer<typeof DecisionSetting>[] {
    const rows = this.#db.prepare("SELECT point,mode,timeout_ms AS timeoutMs,revision FROM decision_setting WHERE workspace_hash=?").all(this.#workspace).map(row => DecisionSetting.parse(row));
    return DecisionPointId.options.map(point => rows.find(row => row.point === point) ?? { point, mode: "off", timeoutMs: 1000, revision: 0 });
  }
  configure(raw: z.infer<typeof PutDecisionSettingRequest>): z.infer<typeof DecisionSetting> {
    const input = PutDecisionSettingRequest.parse(raw);
    if (input.point === "compaction_keep" && input.mode === "on") throw new DecisionStoreError("invalid_input", "Compaction retention remains shadow-only");
    return this.#db.transaction(() => {
      const old = this.settings().find(item => item.point === input.point)!;
      if (old.revision !== input.expectedRevision) throw new DecisionStoreError("conflict", "The point revision changed; reload before saving");
      const next = { point: input.point, mode: input.mode, timeoutMs: input.timeoutMs ?? old.timeoutMs, revision: old.revision + 1 };
      this.#db.prepare(`INSERT INTO decision_setting VALUES (?,?,?,?,?) ON CONFLICT(workspace_hash,point)
        DO UPDATE SET mode=excluded.mode,timeout_ms=excluded.timeout_ms,revision=excluded.revision`).run(this.#workspace, next.point, next.mode, next.timeoutMs, next.revision);
      return next;
    }).immediate();
  }

  append(raw: DecisionRecord): void {
    const row = DecisionRecord.parse(raw);
    if (row.workspaceHash !== this.#workspace) throw new DecisionStoreError("invalid_input", "Decision workspace does not match its store");
    if (row.stateHash !== digest(row.state)) throw new DecisionStoreError("invalid_input", "Decision state identity changed");
    const expectedSchema = Object.keys(row.questions).length ? digest(JSON.stringify([row.point, row.questions])) : digest("unavailable");
    if (row.schemaHash !== expectedSchema) throw new DecisionStoreError("invalid_input", "Decision schema identity changed");
    const json = JSON.stringify(row);
    if (json.length > 256_000 || Object.keys(row.questions).length > 20) throw new DecisionStoreError("invalid_input", "Decision record exceeds its size cap");
    if (row.acted && (row.mode !== "on" || row.reason !== null || row.prediction === null)) throw new DecisionStoreError("invalid_input", "A fallback or shadow decision cannot be marked acted on");
    const keys = Object.keys(row.questions);
    if (row.prediction && (Object.keys(row.prediction).length !== keys.length || keys.some(key => !Object.hasOwn(row.prediction!, key)))) throw new DecisionStoreError("invalid_input", "Prediction questions do not match the schema");
    for (const key of keys) {
      if (!Object.hasOwn(row.fallback, key)) throw new DecisionStoreError("invalid_input", "A question requires a deterministic fallback");
      const question = row.questions[key]!, answer = row.prediction?.[key];
      if (!answer) continue;
      const outcomes = question.type === "yesno" ? ["true", "false"] : question.type === "choice" ? Object.keys(question.criteria) : question.criteria.map((_, i) => String(i));
      const distributions = [answer.probabilities], original = row.provenance[key]?.rawProbabilities;
      if (original) distributions.push(original);
      if (answer.type !== question.type || distributions.some(probabilities => Object.keys(probabilities).length !== outcomes.length || outcomes.some(outcome => !Object.hasOwn(probabilities, outcome)) || Math.abs(Object.values(probabilities).reduce((sum, value) => sum + value, 0) - 1) > 1e-6)) throw new DecisionStoreError("invalid_input", "Prediction outcomes do not match the schema");
      if ((question.type === "yesno" && typeof answer.value !== "boolean") || (question.type === "choice" && (typeof answer.value !== "string" || !outcomes.includes(answer.value))) || (question.type === "score" && (typeof answer.value !== "number" || answer.value < 0 || answer.value > outcomes.length - 1))) throw new DecisionStoreError("invalid_input", "Prediction value does not match the question");
    }
    this.#db.transaction(() => {
      const failed = row.reason !== null && row.reason !== "off" && row.reason !== "shadow" && row.reason !== "low_confidence" && row.reason !== "unsafe";
      this.#db.prepare("INSERT INTO decision VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)").run(row.id, this.#workspace, row.sessionId, row.turnId, row.messageId, row.point, row.backend, row.model, row.backendIdentity ?? null, row.atMs, row.inputSchemaHash ?? row.schemaHash, failed ? 1 : 0, json);
      for (const key of keys) {
        const answer = row.prediction?.[key], evidence = row.provenance[key];
        this.#db.prepare("INSERT INTO decision_question VALUES (?,?,?,?,?,?,?,?)").run(row.id, key, row.questions[key]!.type, answer ? JSON.stringify(answer.value) : null, JSON.stringify(row.fallback[key]), answer ? JSON.stringify(evidence?.rawProbabilities ?? answer.probabilities) : null, answer?.confidence ?? null, answer ? evidence?.source ?? "stated" : null);
      }
    }).immediate();
  }

  rejectApplication(id: string, reason: "cancelled" | "local_only"): boolean {
    DecisionId.parse(id);
    if (reason !== "cancelled" && reason !== "local_only") throw new DecisionStoreError("invalid_input", "Invalid application rejection");
    return this.#db.transaction(() => {
      if (!this.get(id)) throw new DecisionStoreError("not_found", "Decision not found");
      return this.#db.prepare("INSERT INTO decision_application_rejection VALUES (?,?,?,?) ON CONFLICT(decision_id) DO NOTHING").run(id, this.#workspace, reason, this.#clock()).changes === 1;
    }).immediate();
  }

  #feedback(id: string): z.infer<typeof DecisionFeedback>[] {
    return this.#db.prepare("SELECT question_id AS questionId,source,verdict,correct_label AS correctLabel,revision,at_ms AS atMs FROM decision_feedback WHERE decision_id=? ORDER BY question_id,source").all(id).map(raw => {
      const row = z.object({ questionId: z.string(), source: z.string(), verdict: z.number().nullable(), correctLabel: z.string().nullable(), revision: z.number(), atMs: z.number() }).parse(raw);
      return DecisionFeedback.parse({ ...row, verdict: row.verdict === null ? null : row.verdict === 1 });
    });
  }
  #read(raw: unknown): DecisionWithFeedback {
    const entry = z.object({ id: z.string(), workspace_hash: z.string(), record_json: z.string() }).parse(raw);
    const record = DecisionRecord.parse(JSON.parse(entry.record_json) as unknown);
    if (record.id !== entry.id || record.workspaceHash !== this.#workspace || entry.workspace_hash !== this.#workspace) throw new Error("Decision ownership metadata is inconsistent");
    const rejection = this.#db.prepare("SELECT reason FROM decision_application_rejection WHERE decision_id=? AND workspace_hash=?").get(record.id, this.#workspace) as { reason: "cancelled" | "local_only" } | undefined;
    return { ...record, ...(rejection ? { acted: false, effective: record.fallback, reason: rejection.reason, ...(record.questionReasons ? { questionReasons: Object.fromEntries(Object.entries(record.questionReasons).map(([key, reason]) => [key, reason ?? rejection.reason])) } : {}) } : {}), feedback: this.#feedback(record.id) };
  }
  get(id: string): DecisionWithFeedback | null {
    const row = this.#db.prepare("SELECT id,workspace_hash,record_json FROM decision WHERE workspace_hash=? AND id=?").get(this.#workspace, DecisionId.parse(id));
    return row ? this.#read(row) : null;
  }
  list(raw: z.input<typeof DecisionListQuery> = {}): DecisionPage {
    const input = DecisionListQuery.parse(raw), where = ["workspace_hash=?"], args: (string | number)[] = [this.#workspace];
    if (input.point) { where.push("point=?"); args.push(input.point); }
    if (input.sessionId) { where.push("session_id=?"); args.push(input.sessionId); }
    if (input.cursor) {
      let cursor: z.infer<typeof cursorSchema>;
      try { cursor = cursorSchema.parse(JSON.parse(Buffer.from(input.cursor, "base64url").toString("utf8")) as unknown); }
      catch { throw new DecisionStoreError("invalid_input", "Invalid decision cursor"); }
      where.push("(at_ms < ? OR (at_ms = ? AND id < ?))"); args.push(cursor.atMs, cursor.atMs, cursor.id);
    }
    const limit = input.limit ?? 50;
    const rows = this.#db.prepare(`SELECT id,workspace_hash,record_json FROM decision WHERE ${where.join(" AND ")} ORDER BY at_ms DESC,id DESC LIMIT ?`).all(...args, limit + 1);
    const records = rows.slice(0, limit).map(row => this.#read(row)), last = records.at(-1);
    return { records, nextCursor: rows.length > limit && last ? Buffer.from(JSON.stringify({ atMs: last.atMs, id: last.id })).toString("base64url") : null };
  }

  feedback(raw: z.infer<typeof feedbackInput>): z.infer<typeof DecisionFeedback> {
    const input = feedbackInput.parse(raw), source = input.source ?? "user";
    return this.#db.transaction(() => {
      const record = this.get(input.id);
      if (!record) throw new DecisionStoreError("not_found", "Decision not found");
      if (record.sessionId !== input.sessionId || record.messageId !== input.messageId) throw new DecisionStoreError("invalid_input", "Feedback does not match the owning message");
      const question = record.questions[input.questionId], answer = record.prediction?.[input.questionId];
      if (!question || !answer) throw new DecisionStoreError("invalid_input", "Question has no prediction to label");
      const old = record.feedback.find(item => item.questionId === input.questionId && item.source === source);
      if ((old?.revision ?? 0) !== input.expectedRevision) throw new DecisionStoreError("conflict", "Feedback revision changed; reload before saving");
      let correctLabel = input.correctLabel ?? null;
      if (correctLabel === null && source === "user" && input.verdict !== null) {
        if (question.type === "yesno") correctLabel = String(input.verdict ? answer.value : !answer.value);
        else if (question.type === "choice" && input.verdict) correctLabel = String(answer.value);
      }
      const labels = question.type === "yesno" ? ["true", "false"] : question.type === "choice" ? Object.keys(question.criteria) : question.criteria.map((_, i) => String(i));
      if (correctLabel !== null && !labels.includes(correctLabel)) throw new DecisionStoreError("invalid_input", "Correct label is not an outcome of this question");
      if (correctLabel !== null && question.type !== "score" && input.verdict !== null && (correctLabel === String(answer.value)) !== input.verdict) throw new DecisionStoreError("invalid_input", "Correct label conflicts with the right/wrong verdict");
      const value = { questionId: input.questionId, source, verdict: input.verdict, correctLabel, revision: (old?.revision ?? 0) + 1, atMs: this.#clock() };
      this.#db.prepare(`INSERT INTO decision_feedback VALUES (?,?,?,?,?,?,?) ON CONFLICT(decision_id,question_id,source)
        DO UPDATE SET verdict=excluded.verdict,correct_label=excluded.correct_label,revision=excluded.revision,at_ms=excluded.at_ms`).run(input.id, input.questionId, source, input.verdict === null ? null : input.verdict ? 1 : 0, correctLabel, value.revision, value.atMs);
      return value;
    }).immediate();
  }

  metrics(): DecisionMetrics {
    const totals = this.#db.prepare("SELECT d.point,COUNT(*) AS decisions,SUM(CASE WHEN d.failed=1 OR r.decision_id IS NOT NULL THEN 1 ELSE 0 END) AS failed FROM decision d LEFT JOIN decision_application_rejection r ON r.decision_id=d.id AND r.workspace_hash=d.workspace_hash WHERE d.workspace_hash=? GROUP BY d.point").all(this.#workspace).map(row => z.object({ point: DecisionPointId, decisions: count, failed: count }).parse(row));
    const stats = this.#db.prepare(`SELECT d.point,
      SUM(CASE WHEN q.prediction_json IS NOT NULL THEN 1 ELSE 0 END) AS predictedQuestions,
      SUM(CASE WHEN q.prediction_json=q.fallback_json THEN 1 ELSE 0 END) AS agreed,
      COUNT(COALESCE(u.verdict,o.verdict)) AS labeled,
      SUM(CASE WHEN COALESCE(u.verdict,o.verdict)=1 THEN 1 ELSE 0 END) AS correct,
      SUM(CASE WHEN u.verdict IS NOT NULL THEN 1 ELSE 0 END) AS userLabeled,
      SUM(CASE WHEN u.verdict IS NULL AND o.verdict IS NOT NULL THEN 1 ELSE 0 END) AS outcomeLabeled,
      SUM(CASE WHEN u.correct_label IS NOT NULL THEN 1 ELSE 0 END) AS eligibleLabels
      FROM decision d JOIN decision_question q ON q.decision_id=d.id
      LEFT JOIN decision_feedback u ON u.decision_id=q.decision_id AND u.question_id=q.question_id AND u.source='user'
      LEFT JOIN decision_feedback o ON o.decision_id=q.decision_id AND o.question_id=q.question_id AND o.source='outcome'
      WHERE d.workspace_hash=? GROUP BY d.point`).all(this.#workspace).map(row => z.object({ point: DecisionPointId, predictedQuestions: count, agreed: count, labeled: count, correct: count, userLabeled: count, outcomeLabeled: count, eligibleLabels: count }).parse(row));
    const bins = this.#db.prepare(`SELECT d.point,MIN(CAST(q.confidence*10 AS INTEGER),9) AS bin,COUNT(*) AS count
      FROM decision d JOIN decision_question q ON q.decision_id=d.id WHERE d.workspace_hash=? AND q.confidence IS NOT NULL GROUP BY d.point,bin`).all(this.#workspace).map(row => z.object({ point: DecisionPointId, bin: z.number().int().min(0).max(9), count }).parse(row));
    return DecisionMetrics.parse({ points: DecisionPointId.options.map(point => {
      const total = totals.find(row => row.point === point), value = stats.find(row => row.point === point);
      return { point, decisions: total?.decisions ?? 0, failed: total?.failed ?? 0,
        predictedQuestions: value?.predictedQuestions ?? 0, agreed: value?.agreed ?? 0, labeled: value?.labeled ?? 0, correct: value?.correct ?? 0,
        accuracy: value?.labeled ? value.correct / value.labeled : null, agreement: value?.predictedQuestions ? value.agreed / value.predictedQuestions : null,
        userLabeled: value?.userLabeled ?? 0, outcomeLabeled: value?.outcomeLabeled ?? 0, eligibleLabels: value?.eligibleLabels ?? 0,
        confidenceHistogram: Array.from({ length: 10 }, (_, bin) => ({ from: bin / 10, to: (bin + 1) / 10, count: bins.find(row => row.point === point && row.bin === bin)?.count ?? 0 })),
      };
    }) });
  }
  calibration(raw: z.infer<typeof calibrationKey>): (z.infer<typeof temperatureFit> & { readonly datasetHash: string }) | null {
    const key = calibrationKey.parse(raw);
    const args = [this.#workspace, key.point, key.backend, key.model, key.backendIdentity, key.source, key.questionId, key.schemaHash];
    const rows = this.#db.prepare(`SELECT d.id,d.at_ms,q.probabilities_json,f.correct_label
      FROM decision d JOIN decision_question q ON q.decision_id=d.id
      JOIN decision_feedback f ON f.decision_id=q.decision_id AND f.question_id=q.question_id AND f.source='user'
      WHERE d.workspace_hash=? AND d.point=? AND d.backend=? AND d.model=? AND d.backend_identity=?
        AND q.probability_source=? AND q.question_id=? AND d.schema_hash=? AND f.correct_label IS NOT NULL AND q.probabilities_json IS NOT NULL
      ORDER BY d.at_ms DESC,d.id DESC LIMIT 2000`).all(...args);
    if (rows.length < 200) return null;
    const samples: CalibrationSample[] = rows.map(raw => {
      const row = z.object({ id: z.string(), at_ms: z.number().int(), probabilities_json: z.string(), correct_label: z.string() }).parse(raw);
      return { id: row.id, atMs: row.at_ms, probabilities: z.record(z.string(), z.number().finite().min(0).max(1)).parse(JSON.parse(row.probabilities_json) as unknown), correctLabel: row.correct_label };
    });
    const datasetHash = digest(JSON.stringify(samples));
    const previous = this.#db.prepare(`SELECT dataset_hash,fit_json FROM decision_temperature WHERE
      workspace_hash=? AND point=? AND backend=? AND model=? AND backend_identity=? AND probability_source=? AND question_id=? AND schema_hash=?`).get(...args);
    if (previous) {
      const row = z.object({ dataset_hash: z.string(), fit_json: z.string() }).parse(previous);
      if (row.dataset_hash === datasetHash) {
        const fit = temperatureFit.nullable().parse(JSON.parse(row.fit_json) as unknown);
        return fit ? { ...fit, datasetHash } : null;
      }
    }
    const fit = fitTemperature(samples);
    this.#db.prepare(`INSERT INTO decision_temperature VALUES (?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(workspace_hash,point,backend,model,backend_identity,probability_source,question_id,schema_hash)
      DO UPDATE SET dataset_hash=excluded.dataset_hash,fit_json=excluded.fit_json,at_ms=excluded.at_ms`).run(...args, datasetHash, JSON.stringify(fit), this.#clock());
    return fit ? { ...fit, datasetHash } : null;
  }
  close(): void { this.#db.close(); }
}
