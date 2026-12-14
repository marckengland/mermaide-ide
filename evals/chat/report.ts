import type { ChatCase } from "./cases.ts";

interface RenderResult { rendered: boolean; problems: readonly string[]; tables: number; diagrams: number }
export async function captureReply(options: {
  results: Record<string, unknown>[];
  entry: Record<string, unknown> & { failures: string[] };
  persist(): void;
  kind: ChatCase["kind"];
  render(): Promise<RenderResult>;
}): Promise<void> {
  options.entry.status = "pending-render";
  options.results.push(options.entry);
  options.persist();
  try {
    const render = await options.render();
    options.entry.render = render;
    if (!render.rendered || render.problems.length) options.entry.failures.push("Reply failed production-component rendering or CSP checks.");
    if (options.kind === "table" && render.tables < 1 || (options.kind === "chart" || options.kind === "diagram") && render.diagrams < 1) options.entry.failures.push("The requested visual did not appear in the renderer.");
  } catch {
    options.entry.failures.push("Reply rendering failed. Sensitive error details omitted.");
  }
  options.entry.status = options.entry.failures.length ? "failed" : "passed";
  options.persist();
}
