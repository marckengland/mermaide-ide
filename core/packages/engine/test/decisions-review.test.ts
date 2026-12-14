import { afterEach, expect, it } from "vitest";
import { DecisionRecord } from "@mermaide/protocol";
import { DecisionService } from "../src/decisions/service.ts";
import type { DecisionContext, DecisionLog } from "../src/decisions/types.ts";

const services: DecisionService[] = [];
afterEach(() => { services.splice(0).forEach(service => service.close()); });
const context = (): DecisionContext => ({ workspaceHash: "workspace", sessionId: "session", turnId: "turn", messageId: "turn:1", localOnly: false, signal: new AbortController().signal, fallback: {}, eligible: {} });
function fixture(answers: unknown) {
  const records: DecisionLog[] = [];
  const service = new DecisionService({ settings: () => ({ mode: "on" }), redact: text => text, record: row => { DecisionRecord.parse(row); records.push(row); }, backend: () => ({ id: "builtin", identity: "review-fixture", local: true, run: async () => ({ model: "fixture", response: { answers } }) }) });
  services.push(service); return { service, records };
}

it("admits fractional scores only within an explicit deterministic score range", async () => {
  const { service, records } = fixture({ severity: { type: "score", probabilities: { 0: 0, 1: 0.1, 2: 0.9 } } });
  const request = { point: "task_difficulty" as const, state: "Score fixture", questions: { severity: { type: "score" as const, instructions: "Assess severity", criteria: ["Low", "Medium", "High"] } } };
  const ctx = { ...context(), fallback: { severity: 0 }, eligible: { severity: [0, 1, 2] }, scoreRanges: { severity: { min: 0, max: 2 } } };
  const result = await service.decide(request, ctx);
  expect(result.reason).toBeNull(); expect(result.acted).toBe(true);
  expect(result.effective.severity).toBeCloseTo(1.9, 12);
  expect(result.prediction?.severity?.confidence).toBeCloseTo(0.85, 12);
  expect(records).toHaveLength(1);
  expect(await service.decide(request, { ...ctx, scoreRanges: { severity: { min: 0, max: 1 } } })).toMatchObject({ effective: { severity: 0 }, reason: "unsafe", acted: false });
  expect(await service.decide(request, { ...ctx, scoreRanges: {} })).toMatchObject({ effective: { severity: 0 }, reason: "unsafe", acted: false });
  expect(await service.decide(request, { ...ctx, scoreRanges: { severity: { min: 2, max: 0 } } })).toMatchObject({ effective: { severity: 0 }, reason: "unsafe", acted: false });
});

it("gates independent memory entries separately and records partial fallback reasons", async () => {
  const { service, records } = fixture({ irrelevant: { type: "noul", noul: 0.01 }, uncertain: { type: "noul", noul: 0.5 }, relevant: { type: "noul", noul: 0.99 } });
  const question = { type: "yesno" as const, instructions: "Keep this entry?" };
  const result = await service.decide({ point: "memory_keep", state: "Three independent entries", questions: { irrelevant: question, uncertain: question, relevant: question } }, { ...context(), fallback: { irrelevant: true, uncertain: true, relevant: true }, eligible: { irrelevant: [true, false], uncertain: [true, false], relevant: [true, false] } });
  expect(result).toMatchObject({ effective: { irrelevant: false, uncertain: true, relevant: true }, acted: true, reason: null, questionReasons: { irrelevant: null, uncertain: "low_confidence", relevant: null } });
  expect(records).toHaveLength(1);
  expect(records[0]).toMatchObject({ acted: true, reason: null, questionReasons: { uncertain: "low_confidence" } });
});

it.each(["constructor", "toString", "valueOf", "hasOwnProperty"])("requires an own eligibility array for question %s and always records fallback", async questionId => {
  const { service, records } = fixture({ [questionId]: { type: "noul", noul: 0.01 } });
  const request = { point: "memory_keep" as const, state: "One entry", questions: { [questionId]: { type: "yesno" as const, instructions: "Keep?" } } };
  const ctx = { ...context(), fallback: { [questionId]: true } };
  expect(await service.decide(request, ctx)).toMatchObject({ effective: { [questionId]: true }, reason: "unsafe", acted: false });
  expect(await service.decide(request, { ...ctx, eligible: Object.create({ [questionId]: [false, true] }) })).toMatchObject({ effective: { [questionId]: true }, reason: "unsafe", acted: false });
  expect(await service.decide(request, { ...ctx, eligible: { [questionId]: [false, true] } })).toMatchObject({ effective: { [questionId]: false }, reason: null, acted: true });
  expect(records).toHaveLength(3);
});
