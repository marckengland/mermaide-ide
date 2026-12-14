import { expect, it } from "vitest";
import { Redactor } from "@mermaide/policy";
import { goalEvaluationPrompt } from "../src/goal-evaluation-prompt.ts";

it("redacts todo and verification strings before JSON encoding can change a known secret", () => {
  const redactor = new Redactor(), secret = 'synthetic-goal-secret:"quoted"';
  redactor.remember("goal-fixture", secret);
  const prompt = goalEvaluationPrompt({ objective: "Finish the task.", lastAssistant: "Work remains.", todos: { items: [{ content: secret }] }, verification: { passed: false, results: [{ output: secret }, { path: "NuGet.config", output: '<add key="ClearTextPassword" value="synthetic-nuget-goal-secret" />' }] } }, (text, file) => redactor.redact(text, file ? { path: file } : undefined).text);
  expect(prompt).not.toContain("synthetic-goal-secret");
  expect(prompt).not.toContain("synthetic-nuget-goal-secret");
  expect(prompt).toContain("Finish the task.");
  expect(prompt).toContain('"passed":false');
});
