import type { ModelClient, ModelRequest } from "@mermaide/engine";
import type { SessionId, TurnId } from "@mermaide/protocol";
import { SPEC_ANALYSIS_STEP, type SpecAnalysisPort, type SpecAnalysisReply } from "@mermaide/specs";

/**
 * The spec engine's staleness analysis (R3.7) as one side call: the `cheap` role over the chain
 * `chain` picks for the spec's pinned model (`specAnalysisChain`: local-only mode and a local
 * pin keep it local), no tools, its own step (`SPEC_ANALYSIS_STEP`, which telemetry records under
 * the `cheap` role), and a fresh session and turn id so its usage stays apart from any turn's.
 */
export function specAnalysisPort(input: {
  readonly chain: (sessionModel: string | null) => readonly string[];
  readonly client: (chain: readonly string[]) => ModelClient;
  readonly ids: { session(): SessionId; turn(): TurnId };
}): SpecAnalysisPort {
  return async ({ sessionModel, system, prompt, signal }): Promise<SpecAnalysisReply> => {
    const chain = input.chain(sessionModel);
    if (chain.length === 0) return { kind: "unavailable", reason: "No model may run the spec analysis: set the cheap role (or a default model) in models.yaml; local-only mode and specs on a local model need a local one. The list comes from requirement ids alone." };
    const request: ModelRequest = { sessionId: input.ids.session(), turnId: input.ids.turn(), step: SPEC_ANALYSIS_STEP, system, messages: [{ role: "user", content: [{ type: "text", text: prompt }] }], tools: [] };
    let text = "";
    try {
      for await (const event of input.client(chain).stream(request, signal)) {
        if (event.type === "text-delta") text += event.text;
        else if (event.type === "error") return { kind: "failed", message: event.error.message };
        else if (event.type === "finish") break;
      }
    } catch (error) {
      return { kind: "failed", message: error instanceof Error ? error.message : String(error) };
    }
    return { kind: "replied", text };
  };
}
