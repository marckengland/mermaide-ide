import type { ModelTokenLogprob } from "../turn/model.ts";

/** Locate a selected wire label in one bounded, schema-shaped answer object. */
function labelSpan(text: string, question: string): { start: number; end: number } | null {
  const matches = [...text.matchAll(new RegExp('"' + question + '"\\s*:\\s*\\{', "g"))];
  if (matches.length !== 1) return null;
  const match = matches[0]!, start = match.index + match[0].length - 1;
  let depth = 0, quoted = false, escaped = false, end = start;
  for (; end < text.length; end++) {
    const char = text[end];
    if (quoted) { if (escaped) escaped = false; else if (char === "\\") escaped = true; else if (char === '"') quoted = false; }
    else if (char === '"') quoted = true;
    else if (char === "{") depth++;
    else if (char === "}" && --depth === 0) break;
  }
  const labels = [...text.slice(start, end + 1).matchAll(/"selected"\s*:\s*"([0-9]+)"/g)];
  if (labels.length !== 1) return null;
  const label = labels[0]!, at = start + label.index + label[0].lastIndexOf(label[1]!);
  return { start: at, end: at + label[1]!.length };
}

/** Only complete alternatives for one aligned lexical label can become class probabilities. */
export function tokenDistribution(text: string, question: string, codes: readonly string[], rows: readonly ModelTokenLogprob[] | undefined): Record<string, number> | null {
  if (!rows || rows.map(row => row.token).join("") !== text) return null;
  const span = labelSpan(text, question);
  if (!span) return null;
  let offset = 0;
  for (const row of rows) {
    const end = offset + row.token.length;
    if (offset <= span.start && end >= span.end) {
      const prefix = row.token.slice(0, span.start - offset), suffix = row.token.slice(span.end - offset);
      if (!/^["\s]*$/.test(prefix) || !/^["\s]*$/.test(suffix)) return null;
      const probabilities = new Map<string, number>();
      for (const alternative of [row, ...row.alternatives]) {
        const code = codes.find(code => prefix + code + suffix === alternative.token);
        if (code === undefined) continue;
        if (!Number.isFinite(alternative.logprob) || alternative.logprob > 0) return null;
        const old = probabilities.get(code), value = Math.exp(alternative.logprob);
        if (old !== undefined && Math.abs(old - value) > 1e-9) return null;
        probabilities.set(code, value);
      }
      if (probabilities.size !== codes.length) return null;
      const sum = [...probabilities.values()].reduce((sum, value) => sum + value, 0);
      if (!(sum > 0)) return null;
      return Object.fromEntries(codes.map(code => [code, probabilities.get(code)! / sum]));
    }
    offset = end;
  }
  return null;
}
