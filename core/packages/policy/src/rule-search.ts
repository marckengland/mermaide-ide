// Faster ways to run the redactor's two scans over long text, with the same results (R10.5).
//
// JavaScript's regex engine backtracks where RE2 (which gitleaks runs on) doesn't. Many of
// gitleaks' rules open with a lazy identifier prefix, `[\w.-]{0,50}?`, before their keyword. At
// every position of a long run of identifier characters (a base64 blob, a minified line) the
// engine tries all 51 prefix lengths before moving on, so each such rule costs about 50 steps
// per character of the run (100 of gitleaks' 221 rules have such a prefix, 5 of them up to 100).
// On a 1 MiB base64 blob the five of them that pass the prefilter took 550 of the redactor's 625
// ms. `ruleSearch` finds the rest of the pattern first and then walks back over the prefix,
// which finds the same matches: see `splitLazyPrefix`.
//
// A few rules scan from an anchor to the end of its line: curl-auth-header and curl-auth-user
// (`\bcurl\b(?:.*?|.*?(?:[\r\n]{1,2}.*?){1,5})…`) and nuget-config-password (`<add key="…"
// value="(.{8,})"\s*\/>`). When an anchor finds nothing, the engine tries the next anchor, which
// scans the same line again, so N anchors on a line cost N times the line: 64 KiB of `curl -H x `
// took 0.34 s, 256 KiB 5.5 s. `ruleSearch` remembers where the rest of such a pattern can't match
// (the rest of that line) and skips anchors that end there: see `splitLineAnchor`.
//
// The keyword prefilter asked `includes` once per keyword (244 scans of the text);
// `KeywordScanner` finds every keyword in one pass (Aho-Corasick).

/** A pattern split into its lazy leading class and the rest. */
export interface LazyPrefix {
  /** The pattern without the prefix: the same groups, in the same order. */
  readonly core: string;
  /** The prefix's class, without its brackets. */
  readonly cls: string;
  /** The prefix's upper bound (its lower bound is 0). */
  readonly max: number;
}

const LAZY_PREFIX = /^\[((?:\\.|[^\\\]])+)\]\{0,(\d+)\}\?/;
const QUANTIFIER = /^[?*+{]/;

/**
 * Splits `[C]{0,n}?REST` (also inside leading `(?:` groups) into the class and `REST`, when
 * nothing else binds to the prefix: no `|` at the top level or directly in a wrapping group, and
 * no quantifier on the prefix or a wrapping group. Otherwise `undefined`.
 *
 * Why the matches are the same: say `REST` first matches at `p` when searched from `from`. A
 * match of the whole pattern starts at some `s >= from` and has its `REST` at some `q >= s` with
 * `q - s <= n` and `[s, q)` all in `C`. No `REST` match lies in `[from, p)`, so `q >= p`, and
 * `[s, p)` is then in `C` too. So the leftmost start is the smallest `s` in
 * `[max(from, p - n), p]` with `[s, p)` all in `C`, and there, trying prefix lengths shortest
 * first, the engine reaches `p` (again, nothing earlier matches) and takes `REST`'s match at `p`.
 */
export function splitLazyPrefix(source: string): LazyPrefix | undefined {
  let wrappers = 0;
  while (source.startsWith("(?:", wrappers * 3)) wrappers++;
  const at = wrappers * 3;
  const prefix = LAZY_PREFIX.exec(source.slice(at));
  if (!prefix || prefix[1] === undefined || prefix[2] === undefined) return undefined;
  const after = at + prefix[0].length;
  if (QUANTIFIER.test(source.slice(after))) return undefined;
  const core = source.slice(0, at) + source.slice(after);
  return onlySequence(core, wrappers) ? { core, cls: prefix[1], max: Number(prefix[2]) } : undefined;
}

/** No `|` at the top level or directly inside the first `wrappers` groups, and no quantifier after those groups close. */
function onlySequence(source: string, wrappers: number): boolean {
  // For each open group: whether it's one of the wrapping groups.
  const open: boolean[] = [];
  let opened = 0;
  for (let i = 0; i < source.length; i++) {
    const char = source[i];
    if (char === "\\") {
      i++;
    } else if (char === "[") {
      for (i++; i < source.length && source[i] !== "]"; i++) if (source[i] === "\\") i++;
    } else if (char === "(") {
      open.push(opened < wrappers);
      opened++;
    } else if (char === ")") {
      if (open.pop() === true && QUANTIFIER.test(source.slice(i + 1))) return false;
    } else if (char === "|") {
      if (open.length === 0 || open.at(-1) === true) return false;
    }
  }
  return true;
}

/** Which UTF-16 code units a one-character pattern (a class, an escape, `.`, a literal) matches, one flag per unit. Built once per pattern. */
const unitTables = new Map<string, Uint8Array>();
function unitTable(atom: string, flags = ""): Uint8Array {
  const key = `${flags}/${atom}`;
  let table = unitTables.get(key);
  if (table) return table;
  const regex = new RegExp(`^(?:${atom})$`, flags);
  table = new Uint8Array(0x10000);
  for (let unit = 0; unit < table.length; unit++) table[unit] = regex.test(String.fromCharCode(unit)) ? 1 : 0;
  unitTables.set(key, table);
  return table;
}
const classTable = (cls: string): Uint8Array => unitTable(`[${cls}]`);

// ── Patterns that scan from an anchor to the end of its line ───────────────────────

interface Quantifier {
  readonly min: number;
  readonly max: number;
}

/** A pattern parsed as far as `splitLineAnchor` needs: where each part starts, and what it is. */
type PatternNode =
  | { readonly kind: "unit"; readonly start: number; readonly source: string; readonly quantifier: Quantifier | undefined }
  | { readonly kind: "assertion"; readonly start: number }
  | { readonly kind: "backreference"; readonly start: number }
  | { readonly kind: "group"; readonly start: number; readonly capturing: boolean; readonly lookaround: boolean; readonly alternatives: readonly (readonly PatternNode[])[]; readonly quantifier: Quantifier | undefined };

const QUANTIFIER_AT = /^(?:([*+?])|\{(\d+)(?:(,)(\d*))?\})(\?)?/;

/** Parses alternatives from `at` up to a `)` or the end. `undefined` for syntax it doesn't know (modifier groups). */
function parseAlternatives(source: string, at: number): { readonly alternatives: PatternNode[][]; readonly end: number } | undefined {
  const alternatives: PatternNode[][] = [[]];
  let i = at;
  while (i < source.length && source[i] !== ")") {
    const current = alternatives[alternatives.length - 1] ?? [];
    const char = source[i];
    const start = i;
    if (char === "|") {
      alternatives.push([]);
      i++;
      continue;
    }
    let node: PatternNode;
    if (char === "\\") {
      const next = source[i + 1] ?? "";
      if (next === "b" || next === "B") {
        node = { kind: "assertion", start };
        i += 2;
      } else if (/[1-9k]/.test(next)) {
        node = { kind: "backreference", start };
        i += 2;
      } else {
        const rest = source.slice(i);
        const length = /^\\x[0-9a-fA-F]{2}/.test(rest) ? 4 : /^\\u[0-9a-fA-F]{4}/.test(rest) ? 6 : /^\\c[A-Za-z]/.test(rest) ? 3 : 2;
        node = { kind: "unit", start, source: source.slice(i, i + length), quantifier: undefined };
        i += length;
      }
    } else if (char === "[") {
      let j = i + 1;
      for (; j < source.length && source[j] !== "]"; j++) if (source[j] === "\\") j++;
      node = { kind: "unit", start, source: source.slice(i, j + 1), quantifier: undefined };
      i = j + 1;
    } else if (char === "(") {
      const header = /^\((?:\?(?::|=|!|<=|<!|<[A-Za-z_$][\w$]*>))?/.exec(source.slice(i))?.[0] ?? "(";
      if (source[i + 1] === "?" && header === "(") return undefined;
      const inner = parseAlternatives(source, i + header.length);
      if (!inner || source[inner.end] !== ")") return undefined;
      const lookaround = header === "(?=" || header === "(?!" || header === "(?<=" || header === "(?<!";
      node = { kind: "group", start, capturing: !lookaround && header !== "(?:", lookaround, alternatives: inner.alternatives, quantifier: undefined };
      i = inner.end + 1;
    } else if (char === "^" || char === "$") {
      node = { kind: "assertion", start };
      i++;
    } else {
      node = { kind: "unit", start, source: char === "{" || char === "}" ? `\\${char}` : (char ?? ""), quantifier: undefined };
      i++;
    }
    const quantifier = QUANTIFIER_AT.exec(source.slice(i));
    if (quantifier && (node.kind === "unit" || node.kind === "group")) {
      const [text, symbol, min, comma, max] = quantifier;
      const bounds: Quantifier =
        symbol === "*" ? { min: 0, max: Number.POSITIVE_INFINITY } : symbol === "+" ? { min: 1, max: Number.POSITIVE_INFINITY } : symbol === "?" ? { min: 0, max: 1 } : { min: Number(min), max: comma === undefined ? Number(min) : max === "" ? Number.POSITIVE_INFINITY : Number(max) };
      node = { ...node, quantifier: bounds };
      i += text.length;
    }
    current.push(node);
  }
  return { alternatives, end: i };
}

/** The one-character patterns that can come first in `nodes[from…]`, and whether that part can match nothing. */
function firstUnits(nodes: readonly PatternNode[], from: number): { readonly units: readonly string[]; readonly nullable: boolean } {
  const units: string[] = [];
  for (let i = from; i < nodes.length; i++) {
    const node = nodes[i];
    if (node === undefined || node.kind === "assertion") continue;
    if (node.kind === "backreference") return { units: [...units, "[^]"], nullable: true };
    const own = node.kind === "unit" ? { units: [node.source], nullable: false } : firstUnits(node.alternatives[0] ?? [], 0);
    units.push(...own.units);
    if (!own.nullable && (node.quantifier === undefined || node.quantifier.min > 0)) return { units, nullable: false };
  }
  return { units, nullable: true };
}

const disjoint = (left: readonly string[], right: readonly string[], flags: string): boolean => {
  const a = left.map((unit) => unitTable(unit, flags));
  const b = right.map((unit) => unitTable(unit, flags));
  for (let unit = 0; unit < 0x10000; unit++) if (a.some((table) => table[unit] === 1) && b.some((table) => table[unit] === 1)) return false;
  return true;
};

/**
 * Whether a pattern has at most one end for any start: one-character parts, assertions, and
 * non-capturing groups without alternatives, where every choice of how many times to repeat
 * something is settled by the next character. A repeated part must be followed, before the
 * pattern ends, by a part that must match a character the repeated one can't; then a match
 * can't stop the repetition early (the next part can't match what the repetition would) or go
 * on (the repetition can't match what the next part needs), so it takes exactly one length.
 */
function determinate(nodes: readonly PatternNode[], follow: { readonly units: readonly string[]; readonly nullable: boolean }, flags: string): boolean {
  for (let i = 0; i < nodes.length; i++) {
    const node = nodes[i];
    if (node === undefined || node.kind === "assertion") continue;
    if (node.kind === "backreference" || (node.kind === "group" && (node.capturing || node.lookaround || node.alternatives.length !== 1))) return false;
    const rest = firstUnits(nodes, i + 1);
    const after = rest.nullable ? { units: [...rest.units, ...follow.units], nullable: follow.nullable } : rest;
    if (node.kind === "group" && !determinate(node.alternatives[0] ?? [], after, flags)) return false;
    const { quantifier } = node;
    if (quantifier === undefined || quantifier.min === quantifier.max) {
      if (node.kind === "group" && quantifier !== undefined && quantifier.max > 1) return false;
      continue;
    }
    if (node.kind === "group" && quantifier.max > 1) return false;
    const own = node.kind === "unit" ? { units: [node.source], nullable: false } : firstUnits(node.alternatives[0] ?? [], 0);
    if (own.nullable || after.nullable || !disjoint(own.units, after.units, flags)) return false;
  }
  return true;
}

/** A pattern split into an anchor and a rest that starts by running over the anchor's line. */
export interface LineAnchor {
  /** The pattern up to the group that runs over the line: at most one end for any start. */
  readonly anchor: string;
}

/** `.` repeated with no upper bound (`.*`, `.+`, `.{8,}`, lazy or not). */
const opensWithDotRun = (alternative: readonly PatternNode[]): boolean => {
  const first = alternative[0];
  return first?.kind === "unit" && first.source === "." && first.quantifier !== undefined && first.quantifier.max === Number.POSITIVE_INFINITY;
};
const hasBackreference = (nodes: readonly PatternNode[]): boolean => nodes.some((node) => node.kind === "backreference" || (node.kind === "group" && node.alternatives.some(hasBackreference)));

/**
 * Splits `A(?:.*…|.*…)REST` (or `A(.{8,})REST`, any group each of whose alternatives opens with
 * `.` repeated without an upper bound) into the anchor `A`, when the pattern has no alternation
 * at its top level and no backreference, and `A` has at most one end for any start (see
 * `determinate`; `\bcurl\b` and `<add key="(?:(?:Cleartext)?Password)"\s*value="` do). Otherwise
 * `undefined`.
 *
 * Why skipping is safe: call the part after `A` the rest, and say it matches at `p` when it has a
 * match starting there. It opens with `.` repeated without bound, so if it matches at `p + 1` and
 * `text[p]` is a character `.` matches, it matches at `p` as well (one more repetition, the rest
 * unchanged: nothing refers back to what the group took). So when the rest doesn't match at `a`,
 * it doesn't match anywhere from `a` up to and including `w`, the first character `.` doesn't
 * match (a line break) or the end of the text. The whole pattern matches at a start `s` exactly
 * when `A` matches there and the rest matches where `A` ends, and `A` has only one end. So once
 * the pattern fails at a start whose anchor ends at `a`, any later start whose anchor ends in
 * `[a, w]` fails too, and needn't be tried.
 */
export function splitLineAnchor(source: string): LineAnchor | undefined {
  const parsed = parseAlternatives(source, 0);
  if (!parsed || parsed.end !== source.length || parsed.alternatives.length !== 1) return undefined;
  const nodes = parsed.alternatives[0] ?? [];
  if (hasBackreference(nodes)) return undefined;
  const at = nodes.findIndex((node) => node.kind === "group" && !node.lookaround && node.quantifier === undefined && node.alternatives.every(opensWithDotRun));
  const run = nodes[at];
  if (run === undefined || at === 0) return undefined;
  const anchor = nodes.slice(0, at);
  if (firstUnits(anchor, 0).nullable || !determinate(anchor, { units: [], nullable: true }, "")) return undefined;
  return { anchor: source.slice(0, run.start) };
}

/** A search that skips anchors ending where the rest of the pattern is known not to match. */
function lineAnchorSearch(regex: RegExp, split: LineAnchor): RuleSearch {
  const anchor = new RegExp(split.anchor, regex.flags.replace("d", ""));
  const sticky = new RegExp(regex.source, `${regex.flags.replace("g", "")}y`);
  const dot = unitTable(".", regex.flags.includes("s") ? "s" : "");
  return function* (text) {
    // Where the rest is known not to match: `[deadFrom, deadTo]`.
    let deadFrom = -1;
    let deadTo = -2;
    let from = 0;
    while (from <= text.length) {
      anchor.lastIndex = from;
      const hit = anchor.exec(text);
      if (!hit) return;
      const start = hit.index;
      const anchorEnd = start + hit[0].length;
      from = start + 1;
      if (anchorEnd >= deadFrom && anchorEnd <= deadTo) continue;
      sticky.lastIndex = start;
      const found = sticky.exec(text);
      if (found) {
        yield found;
        // As matchAll does: go on from the end, or by one after an empty match.
        const end = start + found[0].length;
        from = end > start ? end : start + 1;
        continue;
      }
      let wall = anchorEnd;
      while (wall < text.length && dot[text.charCodeAt(wall)] === 1) wall++;
      deadFrom = anchorEnd;
      deadTo = wall;
    }
  };
}

/** Every match of `regex` (which has the `g` flag) in the text, as `text.matchAll(regex)` gives them. */
export type RuleSearch = (text: string) => Iterable<RegExpExecArray>;

/**
 * A search with the same matches as `text.matchAll(regex)`: the same starts, text, groups, and
 * `d`-flag indices. Patterns with a lazy leading class search for the rest and walk back;
 * patterns that run from an anchor over its line skip anchors where the rest can't match.
 * Only for regexes without the `u`, `v`, `i`, or `y` flags, where a class tests one code unit.
 */
export function ruleSearch(regex: RegExp): RuleSearch {
  const eligible = !/[uviy]/.test(regex.flags) && regex.global;
  const split = eligible ? splitLazyPrefix(regex.source) : undefined;
  const lineAnchor = eligible && !split ? splitLineAnchor(regex.source) : undefined;
  if (lineAnchor) return lineAnchorSearch(regex, lineAnchor);
  if (!split) {
    return (text) => {
      regex.lastIndex = 0;
      return text.matchAll(regex);
    };
  }
  const core = new RegExp(split.core, regex.flags);
  const allowed = classTable(split.cls);
  const { max } = split;
  return function* (text) {
    let from = 0;
    while (from <= text.length) {
      core.lastIndex = from;
      const found = core.exec(text);
      if (!found) return;
      const at = found.index;
      const end = at + found[0].length;
      const lowest = Math.max(from, at - max);
      let start = at;
      while (start > lowest && allowed[text.charCodeAt(start - 1)] === 1) start--;
      found[0] = text.slice(start, end);
      found.index = start;
      if (found.indices) found.indices[0] = [start, end];
      yield found;
      // As matchAll does: an empty match moves on by one.
      from = end > start ? end : end + 1;
    }
  };
}

/**
 * Finds which of a set of keywords occur in a text, in one pass: an Aho-Corasick automaton over
 * ASCII (a keyword with other characters is looked for with `includes`). Gives the same answer as
 * `keywords.filter((keyword) => text.includes(keyword))`.
 */
export class KeywordScanner {
  readonly #keywords: readonly string[];
  /** Transitions: `next[state * 128 + unit]`. */
  readonly #next: Int32Array;
  /** The keywords (by index) that end at each state, following failure links. */
  readonly #ends: readonly (readonly number[])[];
  readonly #other: readonly number[];

  constructor(keywords: readonly string[]) {
    this.#keywords = keywords;
    const trie: number[][] = [[]];
    const ends: number[][] = [[]];
    const other: number[] = [];
    keywords.forEach((keyword, index) => {
      if (/[^\x00-\x7f]/.test(keyword)) {
        other.push(index);
        return;
      }
      let state = 0;
      for (let i = 0; i < keyword.length; i++) {
        const row = trie[state] ?? [];
        const unit = keyword.charCodeAt(i);
        let child = row[unit];
        if (child === undefined) {
          child = trie.length;
          row[unit] = child;
          trie.push([]);
          ends.push([]);
        }
        state = child;
      }
      ends[state]?.push(index);
    });
    // Breadth first, fill every missing transition with the failure state's.
    const next = new Int32Array(trie.length * 128);
    const fail = new Int32Array(trie.length);
    const queue: number[] = [];
    for (let unit = 0; unit < 128; unit++) {
      const child = trie[0]?.[unit];
      if (child === undefined) continue;
      next[unit] = child;
      queue.push(child);
    }
    for (let head = 0; head < queue.length; head++) {
      const state = queue[head] ?? 0;
      const failEnds = ends[fail[state] ?? 0] ?? [];
      if (failEnds.length > 0) ends[state]?.push(...failEnds);
      for (let unit = 0; unit < 128; unit++) {
        const child = trie[state]?.[unit];
        const viaFail = next[(fail[state] ?? 0) * 128 + unit] ?? 0;
        if (child === undefined) {
          next[state * 128 + unit] = viaFail;
        } else {
          next[state * 128 + unit] = child;
          fail[child] = viaFail;
          queue.push(child);
        }
      }
    }
    this.#next = next;
    this.#ends = ends;
    this.#other = other;
  }

  /** Whether any keyword occurs in the text: stops at the first. */
  any(text: string): boolean {
    const next = this.#next;
    const ends = this.#ends;
    if ((ends[0]?.length ?? 0) > 0) return true;
    let state = 0;
    for (let i = 0; i < text.length; i++) {
      const unit = text.charCodeAt(i);
      state = unit < 128 ? (next[state * 128 + unit] ?? 0) : 0;
      if ((ends[state]?.length ?? 0) > 0) return true;
    }
    return this.#other.some((index) => text.includes(this.#keywords[index] ?? ""));
  }

  /** The keywords that occur in the text. */
  present(text: string): Set<string> {
    const keywords = this.#keywords;
    const next = this.#next;
    const ends = this.#ends;
    const seen = new Uint8Array(keywords.length);
    // The empty keyword is in every text; the root's ends hold it.
    for (const index of ends[0] ?? []) seen[index] = 1;
    let state = 0;
    for (let i = 0; i < text.length; i++) {
      const unit = text.charCodeAt(i);
      state = unit < 128 ? (next[state * 128 + unit] ?? 0) : 0;
      const here = ends[state];
      if (here !== undefined && here.length > 0) for (const index of here) seen[index] = 1;
    }
    for (const index of this.#other) if (text.includes(keywords[index] ?? "")) seen[index] = 1;
    const found = new Set<string>();
    keywords.forEach((keyword, index) => {
      if (seen[index] === 1) found.add(keyword);
    });
    return found;
  }
}
