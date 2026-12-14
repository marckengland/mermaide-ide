import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { openDecisionStore } from "../src/decisions.ts";

const cleanups: (() => void)[] = [];
afterEach(() => { for (const close of cleanups.splice(0).reverse()) close(); });
const digest = (text: string) => createHash("sha256").update(text).digest("hex");
const backendIdentity = digest("backend-v1");
const questions = { role: { type: "choice" as const, instructions: "Choose a role", criteria: { frontend: "UI", backend: "Core" } } };
const schemaHash = digest(JSON.stringify(["task_role", questions]));
const key = { point: "task_role" as const, backend: "builtin", model: "fake/model", backendIdentity, questionId: "role", schemaHash, source: "stated" as const };
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "mermaide-decision-calibration-")); cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const store = openDecisionStore(join(dir, "telemetry.db"), { workspaceHash: "workspace" }); cleanups.push(() => store.close());
  return store;
}
function record(index: number) {
  const state = JSON.stringify("Task " + index);
  return { id: "dec_" + index.toString(16).padStart(32, "0"), point: "task_role" as const, mode: "on" as const,
    workspaceHash: "workspace", sessionId: "ses_00000000000000000000000001", turnId: "trn_00000000000000000000000001", messageId: "message-" + index, atMs: index,
    backend: "builtin", model: "fake/model", backendIdentity, state, stateHash: digest(state), schemaHash, questions,
    prediction: { role: { type: "choice" as const, value: "frontend", probabilities: { frontend: 0.9, backend: 0.1 }, confidence: 0.8 } },
    effective: { role: "frontend" }, fallback: { role: "backend" }, provenance: { role: { source: "stated" as const, calibration: "uncalibrated" as const } }, reason: null, acted: true, latencyMs: 10, cached: false,
  };
}
function label(store: ReturnType<typeof fixture>, row: ReturnType<typeof record>, index: number) {
  store.feedback({ id: row.id, sessionId: row.sessionId, messageId: row.messageId, questionId: "role", verdict: index % 2 === 1, correctLabel: index % 2 === 1 ? "frontend" : "backend", expectedRevision: 0 });
}

it("rejects incomplete raw distributions and missing held-out evidence on scaled records", () => {
  const store = fixture(), row = record(1);
  const evidence = { source: "stated" as const, calibration: "temperature" as const, temperature: 2, sampleCount: 200, trainCount: 160, validationCount: 40, lossBefore: 1.2, lossAfter: 0.8, rawProbabilities: { frontend: 1 } };
  expect(() => store.append({ ...row, provenance: { role: evidence } })).toThrow();
  expect(() => store.append({ ...row, provenance: { role: { ...evidence, rawProbabilities: row.prediction.role.probabilities, trainCount: 199, validationCount: 1 } } })).toThrow();
});

it("fits at 200 compatible labels and invalidates the dataset when a label is corrected", () => {
  const store = fixture();
  for (let i = 1; i <= 199; i++) { const row = record(i); store.append(row); label(store, row, i); }
  expect(store.calibration(key)).toBeNull();
  const row = record(200); store.append(row); label(store, row, 200);
  const fit = store.calibration(key);
  expect(fit).toMatchObject({ sampleCount: 200, trainCount: 160, validationCount: 40 });
  expect(fit!.temperature).toBeGreaterThan(1);
  expect(store.calibration(key)?.datasetHash).toBe(fit!.datasetHash);
  store.feedback({ id: row.id, sessionId: row.sessionId, messageId: row.messageId, questionId: "role", verdict: true, correctLabel: "frontend", expectedRevision: 1 });
  expect(store.calibration(key)?.datasetHash).not.toBe(fit!.datasetHash);
}, 20_000);

it("does not manufacture ground-truth classes from wrong multi-choice votes", () => {
  const store = fixture();
  for (let i = 1; i <= 200; i++) {
    const row = record(i); store.append(row);
    store.feedback({ id: row.id, sessionId: row.sessionId, messageId: row.messageId, questionId: "role", verdict: false, expectedRevision: 0 });
  }
  expect(store.calibration(key)).toBeNull();
  expect(store.metrics().points.find(point => point.point === "task_role")).toMatchObject({ labeled: 200, correct: 0, eligibleLabels: 0 });
}, 20_000);

it("keeps backend identities and probability sources out of one another's calibration data", () => {
  const store = fixture();
  for (let i = 1; i <= 200; i++) {
    const row = record(i);
    store.append(i % 2 ? row : { ...row, backendIdentity: digest("backend-v2"), provenance: { role: { source: "token-logprobs", calibration: "uncalibrated" } } });
    label(store, row, i);
  }
  expect(store.calibration(key)).toBeNull();
  expect(store.calibration({ ...key, backendIdentity: digest("backend-v2"), source: "token-logprobs" })).toBeNull();
  expect(store.calibration({ ...key, model: "another-model" })).toBeNull();
}, 20_000);

it("fits original backend probabilities rather than repeatedly fitting already scaled predictions", () => {
  const store = fixture();
  for (let i = 1; i <= 200; i++) {
    const row = record(i);
    store.append({ ...row, prediction: { role: { ...row.prediction.role, probabilities: { frontend: 0.75, backend: 0.25 }, confidence: 0.5 } }, provenance: { role: { source: "stated", calibration: "temperature", temperature: 2, sampleCount: 200, trainCount: 160, validationCount: 40, lossBefore: 1.2, lossAfter: 0.8, rawProbabilities: row.prediction.role.probabilities } } });
    label(store, row, i);
  }
  expect(store.calibration(key)?.lossBefore).toBeCloseTo(1.203972804);
}, 20_000);
