import type { ModelClient, ModelRequest, ModelTokenLogprob } from "../src/turn/model.ts";
import { normalizeAnswers } from "../src/decisions/normalize.ts";
import { BuiltinDecisionBackend } from "../src/decisions/builtin.ts";
import { expect, it } from "vitest";

const context = () => ({ sessionId: "ses_00000000000000000000000001", turnId: "trn_00000000000000000000000001", signal: new AbortController().signal });
const input = { point: "task_role" as const, state: "Inspect UI", questions: { role: { type: "choice" as const, instructions: "Choose a role", criteria: { frontend: "UI", backend: "Core" } } } };
const text = '{"answers":{"q0":{"selected":"0","probabilities":{"0":0.95,"1":0.05}}}}';
const prefix = '{"answers":{"q0":{"selected":"';
function backend(output = text, evidence?: readonly ModelTokenLogprob[], tool = false) {
  const requests: ModelRequest[] = [];
  const client: ModelClient = { async *stream(request) {
    requests.push(request);
    if (tool) yield { type: "tool-call", callId: "unexpected", name: "shell", args: { command: "ignored" } };
    yield { type: "text-delta", text: output };
    yield { type: "finish", reason: "stop", ...(evidence ? { logprobs: evidence } : {}) };
  } };
  return { backend: new BuiltinDecisionBackend({ identity: "fixture", local: true, open: async () => ({ client, model: () => "fixture/model" }) }), requests };
}
const evidence = (complete = true): ModelTokenLogprob[] => [
  { token: prefix, logprob: 0, alternatives: [] },
  { token: "0", logprob: Math.log(0.8), alternatives: complete ? [{ token: "0", logprob: Math.log(0.8) }, { token: "1", logprob: Math.log(0.2) }] : [] },
  { token: text.slice(prefix.length + 1), logprob: 0, alternatives: [] },
];

it("uses a bounded tool-free JSON request and marks generated distributions unobserved", async () => {
  const h = backend(), result = await h.backend.run(input, context());
  expect(normalizeAnswers(input.questions, result.response).role).toMatchObject({ value: "frontend", probabilities: { frontend: 0.95, backend: 0.05 } });
  expect(result.sources).toEqual({ role: "stated" });
  expect(h.requests[0]).toMatchObject({ tools: [], step: -10, logprobs: true, responseSchema: { type: "object" } });
  expect(h.requests[0]?.maxOutputTokens).toBeGreaterThan(0);
  expect(h.requests[0]?.maxOutputTokens).toBeLessThanOrEqual(1024);
});

it("prefers complete aligned token evidence over the model's stated numbers", async () => {
  const h = backend(text, evidence()), result = await h.backend.run(input, context());
  const answer = normalizeAnswers(input.questions, result.response).role!;
  expect(answer.probabilities.frontend).toBeCloseTo(0.8, 12);
  expect(answer.probabilities.backend).toBeCloseTo(0.2, 12);
  expect(result.sources).toEqual({ role: "token-logprobs" });
});

it("keeps partial or misaligned token evidence out of the distribution", async () => {
  for (const rows of [evidence(false), evidence().slice(1)]) {
    const result = await backend(text, rows).backend.run(input, context());
    expect(result.sources).toEqual({ role: "stated" });
    expect(normalizeAnswers(input.questions, result.response).role!.probabilities.frontend).toBeCloseTo(0.95, 12);
  }
});

it("supports mixed binary, named choice, and ordinal score questions without leaking wire labels", async () => {
  const request = { point: "review_triage" as const, state: "Finding", questions: {
    duplicate: { type: "yesno" as const, instructions: "Is it a duplicate?" },
    category: input.questions.role,
    severity: { type: "score" as const, instructions: "Rate severity", criteria: ["Low", "Medium", "High"] },
  } };
  const output = JSON.stringify({ answers: {
    q0: { selected: "1", probabilities: { "0": 0.2, "1": 0.8 } },
    q1: { selected: "0", probabilities: { "0": 0.9, "1": 0.1 } },
    q2: { selected: "2", probabilities: { "0": 0.1, "1": 0.3, "2": 0.6 } },
  } });
  const result = await backend(output).backend.run(request, context());
  const answers = normalizeAnswers(request.questions, result.response);
  expect(answers.duplicate).toMatchObject({ value: true });
  expect(answers.category).toMatchObject({ value: "frontend" });
  expect(answers.severity!.value).toBeCloseTo(1.5, 12);
  expect(Object.keys(answers)).toEqual(["duplicate", "category", "severity"]);
});

it("rejects tool calls, incomplete JSON, wrong outcomes, and oversized output", async () => {
  await expect(backend(text, undefined, true).backend.run(input, context())).rejects.toThrow();
  for (const output of ["not JSON", '{"answers":{}}', '{"answers":{"q0":{"selected":"unknown","probabilities":{"0":1,"1":0}}}}', "x".repeat(100_000)]) await expect(backend(output).backend.run(input, context())).rejects.toThrow();
});
