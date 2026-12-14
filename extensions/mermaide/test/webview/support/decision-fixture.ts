import { DecisionService } from "@mermaide/engine";
import type { DecisionWithFeedback } from "@mermaide/protocol";

export async function decisionFixture(input: { workspaceHash: string; sessionId: string; turnId: string; messageId: string }): Promise<DecisionWithFeedback> {
  let record: DecisionWithFeedback | undefined;
  const service = new DecisionService({
    settings: () => ({ mode: "shadow" }), redact: text => text,
    record: row => { record = { ...row, feedback: [] }; },
    backend: () => ({ id: "builtin", identity: "isolated-fixture", local: true, run: async () => ({ model: "fake/model-1", response: { answers: { role: { type: "choice", probabilities: { plan: 0.9, build: 0.1 } } } } }) }),
  });
  try {
    await service.decide({ point: "task_role", state: "Ordinary private source content must remain ephemeral.", questions: { role: { type: "choice", instructions: "Choose a role", criteria: { plan: null, build: null } } } }, { ...input, localOnly: false, signal: new AbortController().signal, fallback: { role: "build" }, eligible: { role: ["plan", "build"] } });
    if (!record) throw new Error("The isolated decision fixture did not record a decision");
    return record;
  } finally { service.close(); }
}
