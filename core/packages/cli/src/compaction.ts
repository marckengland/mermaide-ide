import type { ModelClient, ModelRequest } from "@mermaide/engine";

/** A local session never sends its retained conversation to a cloud summarizer. */
export function compactionChain(input: { model: string | null; defaults: readonly string[]; summarize: readonly string[]; localOnly: boolean; isLocal: (model: string) => boolean }): string[] {
  const current = input.model ?? input.defaults[0];
  const local = input.localOnly || current !== undefined && input.isLocal(current);
  return input.summarize.filter((model) => !local || input.isLocal(model));
}

/** The summarize role owns model/effort selection; the turn's pinned model cannot override it. */
export async function writeCompactionSummary(client: ModelClient, request: ModelRequest, signal: AbortSignal): Promise<unknown> {
  const { model: _model, effort: _effort, ...summaryRequest } = request;
  let text = "";
  let finished = false;
  for await (const event of client.stream(summaryRequest, signal)) {
    if (signal.aborted) throw new Error("Compaction was cancelled.");
    if (event.type === "text-delta") {
      text += event.text;
      if (text.length > 640_000) throw new Error("The compaction response exceeded its limit.");
    } else if (event.type === "finish") {
      if (event.reason !== "stop") throw new Error("The summary did not finish normally.");
      finished = true;
    } else if (event.type === "error" || event.type === "tool-call") throw new Error("The summary did not return plain JSON.");
  }
  if (!finished) throw new Error("The summary stream ended without a completion.");
  return JSON.parse(text);
}
