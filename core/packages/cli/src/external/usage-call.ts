import type { ModelRequest } from "@mermaide/engine";
import { costFromRates, type LlmCall } from "@mermaide/telemetry";
import type { ExternalUsageReport } from "./usage.ts";

/** External account charges have no Mermaide catalog price or provider credential attribution. */
export function externalUsageCall(request: Pick<ModelRequest, "sessionId" | "turnId" | "step" | "model">, report: ExternalUsageReport, options: { workspaceHash: string; at: Date; attribution?: Pick<LlmCall, "specId" | "taskId" | "agentRunId"> | undefined }): LlmCall {
  return {
    at: options.at, workspaceHash: options.workspaceHash, sessionId: request.sessionId, turnId: request.turnId, step: request.step,
    agentRunId: options.attribution?.agentRunId ?? null, specId: options.attribution?.specId ?? null, taskId: options.attribution?.taskId ?? null,
    role: null, provider: "external", model: request.model ?? "external/unknown", tokens: report.tokens,
    usageComplete: report.tokens.input !== null && report.tokens.output !== null && report.tokens.cacheRead !== null && report.tokens.cacheWrite !== null,
    latencyMs: null, cost: costFromRates(report.tokens, undefined, "unpriced"), providerCostUsd: report.providerCostUsd,
    priceSnapshot: null, source: "agent-reported", finishReason: null, raw: report.raw, filesTouched: null,
  };
}
