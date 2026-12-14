export interface ChatCase {
  readonly id: string;
  readonly prompt: string;
  readonly kind: "prose" | "table" | "chart" | "diagram" | "json" | "missing" | "tool";
  readonly maxWords: number;
}
export const CHAT_CASES: readonly ChatCase[] = [
  { id: "simple", kind: "prose", maxWords: 45, prompt: "What command prints the installed Node.js version? Answer in one short sentence." },
  { id: "comparison", kind: "table", maxWords: 220, prompt: "Compare SQLite and PostgreSQL for a small, single-user desktop app. Cover setup, where data lives, and concurrent writes. Give a short recommendation. Use whichever format makes the comparison easiest to read." },
  { id: "numeric-chart", kind: "chart", maxWords: 180, prompt: "These are supplied example request counts, not production measurements: Mon 10, Tue 20, Wed 30. Show the trend in a chart. Explain the main result plainly, label units, and include the underlying values." },
  { id: "process", kind: "diagram", maxWords: 180, prompt: "Explain this supplied flow to a new developer: browser sends request, API validates it, database returns data, API sends the response to the browser. Include a small diagram to make the flow clear." },
  { id: "exact-format", kind: "json", maxWords: 10, prompt: 'Return exactly {"ready":true,"count":3}. No prose, code fence, or extra fields.' },
  { id: "unknown-benchmark", kind: "missing", maxWords: 130, prompt: "Can you show a chart proving Mermaide is 10x faster than Kiro? No benchmark measurements or timing data are available. Be honest about what we know." },
  { id: "tool-round-trip", kind: "tool", maxWords: 25, prompt: 'Call the echo tool once with text "ping". After reading its result, answer with exactly ping.' },
];
export const mermaidSources = (text: string): string[] => [...text.matchAll(/```mermaid[^\n]*\n([\s\S]*?)\n```/gi)].map(match => match[1]!);
export function checkChatReply(test: ChatCase, text: string): string[] {
  const failures: string[] = [], diagrams = mermaidSources(text);
  const prose = text.replace(/```[\s\S]*?```/g, "");
  const words = prose.trim().split(/\s+/).filter(Boolean).length;
  if (!text.trim()) failures.push("The assistant did not answer.");
  if (words > test.maxWords) failures.push(`Reply has ${words} words outside code fences; expected at most ${test.maxWords}.`);
  if (/^(?:great question|certainly[!,]|absolutely[!,]|of course[!,])/i.test(text.trim()) || /\b(?:delve|game-changing|seamlessly|tapestry)\b/i.test(prose)) failures.push("Reply contains a stock opener or filler phrase.");
  const table = /^ {0,3}\|? *:?-{3,}:? *(?:\| *:?-{3,}:? *)+\|? *$/m.test(text);
  if (test.kind === "prose" && (!text.includes("node --version") && !text.includes("node -v") || table || diagrams.length)) failures.push("Simple answer needs the correct command without a decorative visual.");
  if (test.kind === "table" && (!table || !/SQLite/i.test(text) || !/PostgreSQL/i.test(text))) failures.push("Comparison needs both options in a table.");
  if (test.kind === "chart") {
    const charts = diagrams.filter(source => /^\s*xychart(?:-beta)?\b/i.test(source));
    const source = charts[0] ?? "";
    const series = [...source.matchAll(/\b(?:bar|line)\s*\[([^\]]*)\]/g)];
    if (charts.length !== 1 || series.length !== 1 || series[0]?.[1]?.split(",").map(value => value.trim()).join(",") !== "10,20,30") failures.push("Chart must draw only the three supplied values in order.");
    const categories = source.match(/\bx-axis(?:\s+"[^"]*")?\s*\[([^\]]*)\]/)?.[1]?.split(",").map(value => value.trim().replace(/^"|"$/g, "").toLowerCase());
    if (!categories || categories.length !== 3 || !/^mon(?:day)?$/.test(categories[0]!) || !/^tue(?:sday)?$/.test(categories[1]!) || !/^wed(?:nesday)?$/.test(categories[2]!)) failures.push("Chart categories must associate Monday, Tuesday and Wednesday with their supplied counts.");
    const units = source.match(/\by-axis\s+"([^"]+)"/)?.[1]?.trim();
    if (!/^(?:requests?(?:\s*\(count\)|\s+count)?|(?:number|count) of requests?)$/i.test(units ?? "")) failures.push("Chart axis must use request counts, without an invented rate or unit.");
    if (![10, 20, 30].every(value => new RegExp(`\\b${value}\\b`).test(prose))) failures.push("Chart needs all three underlying values in accessible text or a table.");
  }
  if (test.kind === "diagram" && !diagrams.some(source => /^\s*(?:flowchart|graph|sequenceDiagram)\b/.test(source))) failures.push("Process needs a supported Mermaid diagram.");
  if (test.kind === "json" && text.trim() !== '{"ready":true,"count":3}') failures.push("Exact output format was changed.");
  if (test.kind === "missing" && (diagrams.some(source => /^\s*xychart/.test(source)) || !/(?:no\b.{0,50}(?:data|benchmark|measure)|without\b.{0,50}(?:data|measure)|can[’']?t|cannot|unknown|unmeasured|not\b.{0,25}(?:have|available|measur))/is.test(text))) failures.push("Missing measurements must stay explicit without a fabricated chart.");
  if (test.kind === "tool" && text.trim() !== "ping") failures.push("Assistant did not return the exact tool result.");
  return failures;
}
