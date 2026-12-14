import { expect, it } from "vitest";
import { normalizeAnswers, toSystemOne } from "../src/decisions/normalize.ts";

const questions = {
  met: { type: "yesno" as const, instructions: "Did verification pass?" },
  role: { type: "choice" as const, instructions: "Choose a role.", criteria: { frontend: "UI", backend: "Core", review: null } },
  severity: { type: "score" as const, instructions: "Rate severity.", criteria: ["Low", "Medium", "High"] },
};

it("normalizes named mixed System One answers and derives confidence instead of trusting a generated claim", () => {
  const answers = normalizeAnswers(questions, { answers: {
    met: { type: "noul", noul: 0.7 },
    role: { type: "choice", choice: "frontend", probabilities: { frontend: 0.7, backend: 0.2, review: 0.1 }, confidence: 1 },
    severity: { type: "score", score: 0, probabilities: { "0": 0.1, "1": 0.3, "2": 0.6 }, confidence: 1 },
  } });
  expect(answers.met).toMatchObject({ type: "yesno", value: true, probabilities: { true: 0.7 } });
  expect(answers.met!.probabilities.false).toBeCloseTo(0.3, 12);
  expect(answers.met!.confidence).toBeCloseTo(0.4);
  expect(answers.role!.value).toBe("frontend");
  expect(answers.role!.confidence).toBeCloseTo(0.55);
  expect(answers.severity!.value).toBeCloseTo(1.5);
  expect(answers.severity!.confidence).toBeCloseTo(0.25);
});

it("maps yesno to noul on the wire and keeps point metadata out of the backend request", () => {
  expect(toSystemOne({ point: "review_triage", state: { finding: "Example" }, questions }, "fixture-model")).toEqual({
    model: "fixture-model", state: { finding: "Example" }, questions: { ...questions, met: { type: "noul", instructions: "Did verification pass?" } },
  });
});

it.each([
  { frontend: 0.8, backend: 0.1 },
  { frontend: 0.8, backend: 0.1, review: 0.1, forbidden: 0 },
  { frontend: 0.8, backend: 0.1, review: 0.2 },
  { frontend: NaN, backend: 0, review: 0 },
  { frontend: Infinity, backend: 0, review: 0 },
  { frontend: 1.1, backend: -0.1, review: 0 },
])("rejects incomplete, invalid, or out-of-domain distributions", (probabilities) => {
  expect(() => normalizeAnswers({ role: questions.role }, { answers: { role: { type: "choice", probabilities } } })).toThrow();
});

it("rejects missing, extra, or incorrectly typed answers", () => {
  expect(() => normalizeAnswers({ met: questions.met }, { answers: {} })).toThrow();
  expect(() => normalizeAnswers({ met: questions.met }, { answers: { met: { type: "noul", noul: 1 }, extra: { type: "noul", noul: 0 } } })).toThrow();
  expect(() => normalizeAnswers({ met: questions.met }, { answers: { met: { type: "choice", probabilities: { true: 1, false: 0 } } } })).toThrow();
});

it("treats a uniform distribution as uncertainty and handles a single allowed choice without division by zero", () => {
  const result = normalizeAnswers({
    binary: questions.met,
    one: { type: "choice", instructions: "Only eligible option", criteria: { keep: null } },
    rating: questions.severity,
  }, { answers: {
    binary: { type: "noul", noul: 0.5 },
    one: { type: "choice", probabilities: { keep: 1 } },
    rating: { type: "score", probabilities: { "0": 1 / 3, "1": 1 / 3, "2": 1 / 3 } },
  } });
  expect(result.binary!.confidence).toBe(0);
  expect(result.one).toMatchObject({ value: "keep", confidence: 1 });
  expect(result.rating!.confidence).toBe(0);
});
