// Go (RE2) regular expressions as JavaScript ones, for the rule sets ported from Go projects
// (gitleaks). The ported data keeps the upstream pattern text, so a rule update is a diff of
// strings; this turns each pattern into an equivalent `RegExp` when the rules load.
//
// What differs and how it's handled:
// - Flags. RE2 turns `i` and `s` on for a scope (`(?i:…)`) or for the rest of the enclosing
//   group (`(?i)`), across `|`. JavaScript's scoped modifiers exist, but V8 gets some leftmost
//   matches wrong with them (`(?i:[_]?(?:(?:api|h)[_]?)?(?:k|n))` matches `_API_K` from the
//   second character). So no flags are emitted: inside a case-insensitive scope every ASCII
//   letter becomes a two-case class (`k` → `[kK]`, `[a-f]` → `[a-fA-F]`), and inside a
//   dot-all scope `.` becomes `[\s\S]`.
// - `\z` (end of text) is `$` without the `m` flag, and `\A` is `^`.
// - `(?P<name>…)` is `(?<name>…)`.
// - Inside a bracket expression, a leading `]` is a literal, and POSIX classes (`[:alnum:]`)
//   are expanded.
// Anything else RE2-only (`\Q…\E`, `\p{…}`, the `m` and `U` flags) is refused, so a new upstream
// rule that uses it fails the load test instead of matching the wrong thing. Case folding is
// ASCII-only, which covers every ported rule (RE2 would also fold letters like `ſ` and `K`).

const POSIX_CLASSES: Readonly<Record<string, string>> = {
  alnum: "a-zA-Z0-9",
  alpha: "a-zA-Z",
  ascii: "\\x00-\\x7f",
  blank: " \\t",
  cntrl: "\\x00-\\x1f\\x7f",
  digit: "0-9",
  graph: "!-~",
  lower: "a-z",
  print: " -~",
  punct: "!-\\/:-@\\[-`{-~",
  space: " \\t\\n\\v\\f\\r",
  upper: "A-Z",
  word: "\\w",
  xdigit: "0-9A-Fa-f",
};

export class GoRegexpError extends Error {}

interface Flags {
  i: boolean;
  s: boolean;
}

const isLetter = (char: string): boolean => /^[A-Za-z]$/.test(char);
const otherCase = (char: string): string => (char === char.toLowerCase() ? char.toUpperCase() : char.toLowerCase());
const code = (char: string): number => char.charCodeAt(0);
const fromCode = (value: number): string => String.fromCharCode(value);

/** Apply a flag string (`i`, `-i`, `is`, `i-s`) to a flag set. */
function applyFlags(flags: Flags, set: string, pattern: string): Flags {
  const next = { ...flags };
  let on = true;
  for (const char of set) {
    if (char === "-") on = false;
    else if (char === "i" || char === "s") next[char] = on;
    else throw new GoRegexpError(`flag "${char}" isn't supported (in ${pattern})`);
  }
  return next;
}

/** The JavaScript source for a Go regular expression. Throws `GoRegexpError` for syntax it can't translate. */
export function goRegexpSource(pattern: string): string {
  let out = "";
  // Each open group's flags; a bare `(?i)` changes the innermost one until that group closes.
  const stack: Flags[] = [{ i: false, s: false }];
  const flags = (): Flags => {
    const top = stack.at(-1);
    if (!top) throw new GoRegexpError(`unbalanced ")" in ${pattern}`);
    return top;
  };
  let i = 0;
  while (i < pattern.length) {
    const char = pattern[i] ?? "";
    if (char === "\\") {
      const escape = readEscape(pattern, i);
      if (escape.literal !== undefined && flags().i && isLetter(escape.literal)) out += `[${escape.literal}${otherCase(escape.literal)}]`;
      else out += escape.source;
      i = escape.end;
      continue;
    }
    if (char === "[") {
      const parsed = bracket(pattern, i, flags().i);
      out += parsed.source;
      i = parsed.end;
      continue;
    }
    if (char === "(") {
      if (pattern[i + 1] !== "?") {
        stack.push({ ...flags() });
        out += "(";
        i += 1;
        continue;
      }
      if (pattern.startsWith("(?P<", i)) {
        stack.push({ ...flags() });
        out += "(?<";
        i += 4;
        continue;
      }
      const group = /^\(\?([a-zA-Z-]*)([:)])/.exec(pattern.slice(i));
      if (!group) throw new GoRegexpError(`"${pattern.slice(i, i + 3)}" isn't RE2 syntax (in ${pattern})`);
      const [whole, set = "", end] = group;
      const next = applyFlags(flags(), set, pattern);
      if (end === ")") {
        // A bare flag group: the rest of the enclosing group gets these flags.
        const top = flags();
        top.i = next.i;
        top.s = next.s;
      } else {
        stack.push(next);
        out += "(?:";
      }
      i += whole.length;
      continue;
    }
    if (char === ")") {
      stack.pop();
      if (stack.length === 0) throw new GoRegexpError(`unbalanced ")" in ${pattern}`);
      out += ")";
      i += 1;
      continue;
    }
    if (char === "." && flags().s) out += "[\\s\\S]";
    else if (flags().i && isLetter(char)) out += `[${char}${otherCase(char)}]`;
    else out += char;
    i += 1;
  }
  if (stack.length !== 1) throw new GoRegexpError(`unbalanced "(" in ${pattern}`);
  return out;
}

/** An escape at `start` (the backslash): its JavaScript source, the literal character it stands for (if any), and where it ends. */
function readEscape(pattern: string, start: number): { source: string; literal?: string; end: number } {
  const next = pattern[start + 1];
  if (next === undefined) throw new GoRegexpError(`trailing "\\" in ${pattern}`);
  if (next === "z") return { source: "$", end: start + 2 };
  if (next === "A") return { source: "^", end: start + 2 };
  if (next === "x") {
    const hex = /^[0-9a-fA-F]{2}/.exec(pattern.slice(start + 2));
    if (!hex) throw new GoRegexpError(`"\\x" needs two hex digits (in ${pattern})`);
    return { source: `\\x${hex[0]}`, literal: fromCode(parseInt(hex[0], 16)), end: start + 4 };
  }
  if ("dDwWsSbBnrtfv".includes(next)) return { source: `\\${next}`, end: start + 2 };
  if (/[A-Za-z0-9]/.test(next)) throw new GoRegexpError(`"\\${next}" isn't supported (in ${pattern})`);
  return { source: `\\${next}`, literal: next, end: start + 2 };
}

/** Add the other case of every ASCII letter in `[lo, hi]`, as ranges. */
function foldRange(lo: number, hi: number): string {
  let out = "";
  for (const [from, to, shift] of [
    [code("a"), code("z"), -32],
    [code("A"), code("Z"), 32],
  ] as const) {
    const a = Math.max(lo, from);
    const b = Math.min(hi, to);
    if (a > b) continue;
    out += a === b ? fromCode(a + shift) : `${fromCode(a + shift)}-${fromCode(b + shift)}`;
  }
  return out;
}

/** A bracket expression starting at `start` (the `[`): its JavaScript source and where it ends. */
function bracket(pattern: string, start: number, fold: boolean): { source: string; end: number } {
  let i = start + 1;
  let out = "[";
  let extra = "";
  if (pattern[i] === "^") {
    out += "^";
    i += 1;
  }
  /** One class member at `i`: its source, and its code point when it's a single character. */
  const member = (): { source: string; value?: number } => {
    const char = pattern[i] ?? "";
    if (char === "\\") {
      const escape = readEscape(pattern, i);
      if (escape.source === "$" || escape.source === "^") throw new GoRegexpError(`"${pattern.slice(i, escape.end)}" isn't allowed in a class (in ${pattern})`);
      i = escape.end;
      return escape.literal === undefined ? { source: escape.source } : { source: escape.source, value: code(escape.literal) };
    }
    i += 1;
    // A literal `[` or `]` inside a class is escaped for JavaScript.
    return { source: char === "[" || char === "]" ? `\\${char}` : char, value: code(char) };
  };
  let first = true;
  while (i < pattern.length) {
    const char = pattern[i] ?? "";
    // A `]` right after `[` or `[^` is a literal in RE2.
    // The folded letters go first, where they can't join a trailing `-` into a range.
    if (char === "]" && !first) return { source: `${out.startsWith("[^") ? "[^" : "["}${extra}${out.slice(out.startsWith("[^") ? 2 : 1)}]`, end: i + 1 };
    first = false;
    if (char === "[" && pattern[i + 1] === ":") {
      const close = pattern.indexOf(":]", i + 2);
      const name = close === -1 ? undefined : pattern.slice(i + 2, close);
      const expansion = name === undefined ? undefined : POSIX_CLASSES[name];
      if (expansion === undefined) throw new GoRegexpError(`unknown or negated POSIX class in ${pattern}`);
      out += expansion;
      i = close + 2;
      continue;
    }
    const lo = member();
    if (pattern[i] === "-" && pattern[i + 1] !== "]" && pattern[i + 1] !== undefined && lo.value !== undefined) {
      i += 1;
      const hi = member();
      if (hi.value === undefined) throw new GoRegexpError(`bad range in ${pattern}`);
      out += `${lo.source}-${hi.source}`;
      if (fold) extra += foldRange(lo.value, hi.value);
      continue;
    }
    out += lo.source;
    if (fold && lo.value !== undefined && isLetter(fromCode(lo.value))) extra += otherCase(fromCode(lo.value));
  }
  throw new GoRegexpError(`unterminated "[" in ${pattern}`);
}

/**
 * RE2 runs in linear time; a backtracking engine pays for every way a pattern can split the
 * text. gitleaks' semi-generic rules open with two lazy identifier prefixes in a row
 * (`[\w.-]{0,50}?(?i:[\w.-]{0,50}?(?:okta…`), which costs 2,500 steps at every position of a
 * long token. One `{0,100}?` prefix matches the same strings at the same places: both try
 * prefix lengths shortest first, and the rest of the pattern sees the same text either way.
 */
const PREFIX = "[\\w.-]{0,50}?";
export const collapsePrefixes = (source: string): string => source.replaceAll(`${PREFIX}(?:${PREFIX}`, "(?:[\\w.-]{0,100}?");

/** Compile a Go regular expression. `flags` are JavaScript flags (`g`, `d`, `y`); none change the pattern's meaning. */
export function goRegexp(pattern: string, flags = ""): RegExp {
  if (/[imsuv]/.test(flags)) throw new GoRegexpError(`flags "${flags}" would change the pattern's meaning`);
  return new RegExp(collapsePrefixes(goRegexpSource(pattern)), flags);
}
