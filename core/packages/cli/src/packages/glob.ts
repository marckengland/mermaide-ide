export interface GlobBudget { remaining: number }
/** Simple path globs, with a shared work budget. No regex, expansion or package callbacks. */
export function packageGlob(value: string, pattern: string, budget: GlobBudget): boolean {
  const parts = value.split("/"), patterns = pattern.split("/"), memo = new Map<number, boolean>();
  const spend = () => { if (--budget.remaining < 0) throw Error("Package glob complexity budget exceeded."); };
  function component(text: string, glob: string): boolean {
    spend(); if (text.startsWith(".") && !glob.startsWith(".")) return false;
    const chars = Array.from(text), tokens = Array.from(glob); let i = 0, j = 0, star = -1, retry = 0;
    while (i < chars.length) { spend(); if (tokens[j] === "?" || tokens[j] === chars[i]) { i++; j++; } else if (tokens[j] === "*") { star = j++; retry = i; } else if (star >= 0) { j = star + 1; i = ++retry; } else return false; }
    while (tokens[j] === "*") { spend(); j++; } return j === tokens.length;
  }
  function visit(i: number, j: number): boolean {
    spend(); const key = i * (parts.length + 1) + j; if (memo.has(key)) return memo.get(key)!;
    const result = i === patterns.length ? j === parts.length : patterns[i] === "**" ? visit(i + 1, j) || j < parts.length && !parts[j]!.startsWith(".") && visit(i, j + 1) : j < parts.length && component(parts[j]!, patterns[i]!) && visit(i + 1, j + 1);
    memo.set(key, result); return result;
  }
  return visit(0, 0);
}
