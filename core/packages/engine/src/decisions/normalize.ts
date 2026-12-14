import { DecisionQuestion, DecisionRequest, type DecisionAnswer } from "@mermaide/protocol";

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("A decision must contain an answer object");
  return value as Record<string, unknown>;
}
function sameKeys(expected: readonly string[], value: Record<string, unknown>): void {
  const actual = Object.keys(value);
  if (actual.length !== expected.length || expected.some(key => !Object.hasOwn(value, key))) throw new Error("Decision outcomes do not match the declared questions or options");
}
function distribution(keys: readonly string[], raw: unknown): Record<string, number> {
  const values = object(raw);
  sameKeys(keys, values);
  let sum = 0;
  for (const key of keys) {
    const p = values[key];
    if (typeof p !== "number" || !Number.isFinite(p) || p < 0 || p > 1) throw new Error("Decision probabilities must be finite values between zero and one");
    sum += p;
  }
  if (Math.abs(sum - 1) > 1e-6) throw new Error("Decision probabilities must sum to one");
  return Object.fromEntries(keys.map(key => [key, (values[key] as number) / sum]));
}

/** Internal yesno is System One's noul; point and lifecycle metadata stay local. */
export function toSystemOne(raw: DecisionRequest, model: string) {
  const request = DecisionRequest.parse(raw);
  return { model, state: request.state, questions: Object.fromEntries(Object.entries(request.questions).map(([key, question]) => [key, question.type === "yesno" ? { ...question, type: "noul" } : question])) };
}

/** Derive values and confidence from the distribution, never from generated claims. */
export function normalizeAnswers(questions: Readonly<Record<string, DecisionQuestion>>, raw: unknown): Record<string, DecisionAnswer> {
  const answers = object(object(raw).answers);
  sameKeys(Object.keys(questions), answers);
  return Object.fromEntries(Object.entries(questions).map(([key, input]) => {
    const question = DecisionQuestion.parse(input), answer = object(answers[key]);
    if (question.type === "yesno") {
      if (answer.type !== "noul" && answer.type !== "yesno") throw new Error("A yesno question requires a noul or yesno answer");
      const p = answer.type === "noul" ? answer.noul : object(answer.probabilities).true;
      if (typeof p !== "number" || !Number.isFinite(p) || p < 0 || p > 1) throw new Error("A noul probability must be between zero and one");
      const probabilities = answer.type === "noul" ? { true: p, false: 1 - p } : distribution(["true", "false"], answer.probabilities);
      return [key, { type: "yesno", probabilities, confidence: Math.abs(2 * probabilities.true! - 1), value: probabilities.true! > 0.5 }];
    }
    if (answer.type !== question.type) throw new Error("The answer type does not match its question");
    const keys = question.type === "choice" ? Object.keys(question.criteria) : question.criteria.map((_, index) => String(index));
    const probabilities = distribution(keys, answer.probabilities);
    let winner = 0;
    for (let i = 1; i < keys.length; i++) if (probabilities[keys[i]!]! > probabilities[keys[winner]!]!) winner = i;
    if (question.type === "choice") {
      const confidence = keys.length === 1 ? 1 : (probabilities[keys[winner]!]! - 1 / keys.length) / (1 - 1 / keys.length);
      return [key, { type: "choice", probabilities, confidence: Math.max(0, Math.min(1, confidence)), value: keys[winner]! }];
    }
    const value = keys.reduce((sum, key, index) => sum + index * probabilities[key]!, 0);
    const spread = keys.reduce((sum, key, index) => sum + probabilities[key]! * Math.abs(index - winner), 0);
    const uniformSpread = keys.reduce((sum, _, index) => sum + Math.abs(index - (keys.length - 1) / 2), 0) / keys.length;
    return [key, { type: "score", probabilities, value, confidence: Math.max(0, Math.min(1, 1 - spread / uniformSpread)) }];
  }));
}
