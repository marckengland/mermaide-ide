// Copyright (c) 2019 Zachary Rice
// SPDX-License-Identifier: MIT
// Ported from: gitleaks/gitleaks@83d9cd684c87d95d656c1458ef04895a7f1cbd8e detect/detect.go
//
// Modified by the Mermaide contributors: translated from Go to TypeScript, to find secrets in
// tool output and replace them (R10.5). Taken from detect.go: the keyword prefilter (a rule with
// keywords runs only on text that contains one), how a match becomes a secret (newlines trimmed,
// then `secretGroup` or the first non-empty group), the entropy threshold (a secret must exceed
// it), the order of the global and rule allowlists, and `checkFindingAllowed` and
// `checkCommitOrPathAllowed` (OR and AND conditions; `match` and `line` targets). Taken from
// detect/utils.go: `shannonEntropy` and the `filter` step that drops a generic finding when a
// specific rule found the same secret on the same line. Taken from config/allowlist.go: the
// stopword check (lowercase, contains) and allowlist regexes joined into one. Not taken: the
// decoding passes (base64, hex, and percent-encoded text aren't decoded), `gitleaks:allow`
// comments (text a tool prints can't opt out of redaction), commits, baselines, and reports.
// Added for Mermaide: an entropy check for long tokens no rule names, the values the Core
// substituted for `$env:` references, and the replacement with stable `[redacted:<kind>]`
// placeholders.
import { GITLEAKS_GLOBAL_ALLOWLIST, GITLEAKS_RULES, type GitleaksAllowlist, type GitleaksRule } from "./gitleaks-rules.ts";
import { goRegexp, goRegexpSource } from "./go-regexp.ts";
import { KeywordScanner, type RuleSearch, ruleSearch } from "./rule-search.ts";

/** What a finding is: a gitleaks rule id, `high-entropy-string`, or `$env:NAME` for a value the Core substituted. */
export type SecretKind = string;

export interface SecretFinding {
  readonly kind: SecretKind;
  /** UTF-16 offsets of the secret in the scanned text. */
  readonly start: number;
  readonly end: number;
  readonly source: "rule" | "entropy" | "reference";
}

export interface RedactionResult {
  readonly text: string;
  /** What was replaced, in text order, with offsets into the original text. */
  readonly findings: readonly SecretFinding[];
}

export interface ScanOptions {
  /** The file the text came from, when known: rules and allowlists with paths use it. */
  readonly path?: string;
}

/** The placeholder a secret becomes: says what kind it was, and nothing about its value. */
export const redactionPlaceholder = (kind: SecretKind): string => `[redacted:${kind}]`;

interface CompiledAllowlist {
  readonly target: "secret" | "match" | "line";
  readonly regex: RegExp | undefined;
  readonly stopwords: readonly string[];
  readonly paths: RegExp | undefined;
  readonly and: boolean;
}

interface CompiledRule {
  readonly id: string;
  readonly regex: RegExp;
  /** The regex's matches, found faster where the pattern allows (`ruleSearch`). */
  readonly search: RuleSearch;
  readonly entropy: number | undefined;
  readonly keywords: readonly string[];
  readonly secretGroup: number | undefined;
  readonly path: RegExp | undefined;
  readonly allowlists: readonly CompiledAllowlist[];
  readonly generic: boolean;
}

/** A compiled rule set: the rules, the global allowlist, and every keyword the prefilter looks for. */
export interface SecretRules {
  readonly rules: readonly CompiledRule[];
  readonly global: readonly CompiledAllowlist[];
  readonly keywords: readonly string[];
}

/** Allowlist regexes joined into one, as gitleaks does (`joinRegexOr`). */
const joinOr = (patterns: readonly string[]): RegExp | undefined => (patterns.length === 0 ? undefined : new RegExp(patterns.map((pattern) => `(?:${goRegexpSource(pattern)})`).join("|")));

function compileAllowlist(allowlist: GitleaksAllowlist): CompiledAllowlist {
  return {
    target: allowlist.regexTarget ?? "secret",
    regex: joinOr(allowlist.regexes ?? []),
    stopwords: [...new Set((allowlist.stopwords ?? []).map((word) => word.toLowerCase()))],
    paths: joinOr(allowlist.paths ?? []),
    and: allowlist.condition === "AND",
  };
}

/** Compile gitleaks-format rules (the default: gitleaks' own set). Throws if a pattern can't be translated. */
export function compileSecretRules(input: { readonly rules?: readonly GitleaksRule[]; readonly global?: GitleaksAllowlist } = {}): SecretRules {
  const rules = (input.rules ?? GITLEAKS_RULES).map((rule): CompiledRule => {
    const regex = goRegexp(rule.regex, "gd");
    return {
      id: rule.id,
      regex,
      search: ruleSearch(regex),
      entropy: rule.entropy,
      keywords: [...new Set(rule.keywords.map((keyword) => keyword.toLowerCase()))],
      secretGroup: rule.secretGroup,
      path: rule.path === undefined ? undefined : goRegexp(rule.path),
      allowlists: (rule.allowlists ?? []).map(compileAllowlist),
      generic: rule.id.toLowerCase().includes("generic"),
    };
  });
  return { rules, global: [compileAllowlist(input.global ?? GITLEAKS_GLOBAL_ALLOWLIST)], keywords: [...new Set(rules.flatMap((rule) => rule.keywords))] };
}

let defaultRules: SecretRules | undefined;
/** gitleaks' rule set, compiled once. */
export const gitleaksRules = (): SecretRules => (defaultRules ??= compileSecretRules());

/** The prefilter's scanner for each keyword list, built on first use. */
const scanners = new WeakMap<readonly string[], KeywordScanner>();
function keywordScanner(keywords: readonly string[]): KeywordScanner {
  let scanner = scanners.get(keywords);
  if (!scanner) scanners.set(keywords, (scanner = new KeywordScanner(keywords)));
  return scanner;
}

const encoder = new TextEncoder();

/** gitleaks' `shannonEntropy`: symbol counts over code points, divided by the length in UTF-8 bytes. */
export function shannonEntropy(data: string): number {
  if (data === "") return 0;
  const counts = new Map<string, number>();
  for (const char of data) counts.set(char, (counts.get(char) ?? 0) + 1);
  const length = /^[\x00-\x7f]*$/.test(data) ? data.length : encoder.encode(data).length;
  let entropy = 0;
  for (const count of counts.values()) {
    const frequency = count / length;
    entropy -= frequency * Math.log2(frequency);
  }
  return entropy;
}

const containsStopword = (allowlist: CompiledAllowlist, secret: string): boolean => {
  if (allowlist.stopwords.length === 0 || secret === "") return false;
  const lower = secret.toLowerCase();
  // One pass over the secret for all of them (generic-api-key has about 1,500).
  return keywordScanner(allowlist.stopwords).any(lower);
};

/** `checkCommitOrPathAllowed`, without commits: an allowlist that skips the whole text for this path. */
function pathAllowed(allowlists: readonly CompiledAllowlist[], path: string | undefined): boolean {
  if (path === undefined || path === "") return false;
  for (const allowlist of allowlists) {
    if (allowlist.and) {
      // Regexes and stopwords are checked per finding.
      if (allowlist.regex || allowlist.stopwords.length > 0) continue;
      if (allowlist.paths?.test(path)) return true;
    } else if (allowlist.paths?.test(path)) return true;
  }
  return false;
}

/**
 * Where a text's lines break, found once per scan. Looking a finding's line up with
 * `lastIndexOf` and `indexOf` walks the line, so many findings on one long line cost the number
 * of findings times the line.
 */
export class LineIndex {
  readonly #text: string;
  #breaks: number[] | undefined;

  constructor(text: string) {
    this.#text = text;
  }

  get #all(): number[] {
    if (this.#breaks) return this.#breaks;
    const breaks: number[] = [];
    for (let at = this.#text.indexOf("\n"); at !== -1; at = this.#text.indexOf("\n", at + 1)) breaks.push(at);
    return (this.#breaks = breaks);
  }

  /** `text.lastIndexOf("\n", at - 1) + 1`: where the line holding `at` starts. */
  lineStart(at: number): number {
    // lastIndexOf reads a negative position as 0.
    const limit = Math.max(at - 1, 0);
    const breaks = this.#all;
    // The last break at or before `limit`.
    let low = 0;
    let high = breaks.length;
    while (low < high) {
      const mid = (low + high) >>> 1;
      if ((breaks[mid] ?? 0) <= limit) low = mid + 1;
      else high = mid;
    }
    return low === 0 ? 0 : (breaks[low - 1] ?? -1) + 1;
  }

  /** `text.indexOf("\n", at)`, or the text's length when there's none: where the line holding `at` ends. */
  lineEnd(at: number): number {
    const breaks = this.#all;
    let low = 0;
    let high = breaks.length;
    while (low < high) {
      const mid = (low + high) >>> 1;
      if ((breaks[mid] ?? 0) < at) low = mid + 1;
      else high = mid;
    }
    return breaks[low] ?? this.#text.length;
  }
}

/** What one scan shares across its rules: the line index, and what the `line`-target allowlists said about each span. */
interface ScanContext {
  readonly text: string;
  readonly lines: LineIndex;
  /** Per allowlist, `"from:to"` of a span to whether its regex matched it. */
  readonly lineVerdicts: Map<CompiledAllowlist, Map<string, boolean>>;
}

const scanContext = (text: string): ScanContext => ({ text, lines: new LineIndex(text), lineVerdicts: new Map() });

interface Candidate {
  readonly secret: string;
  readonly match: string;
  /** The line or lines holding the match: `[from, to)` in the text. */
  readonly lineFrom: number;
  readonly lineTo: number;
}

/**
 * Whether a `line`-target allowlist's regex matches the candidate's lines. The regex has no `g`
 * or `y` flag, so the answer depends only on the span: it's worked out once per span, not once
 * per finding on it (which is quadratic on a long line full of findings).
 */
function lineAllowed(allowlist: CompiledAllowlist, regex: RegExp, candidate: Candidate, context: ScanContext): boolean {
  let verdicts = context.lineVerdicts.get(allowlist);
  if (!verdicts) context.lineVerdicts.set(allowlist, (verdicts = new Map()));
  const key = `${candidate.lineFrom}:${candidate.lineTo}`;
  let verdict = verdicts.get(key);
  if (verdict === undefined) {
    const line = context.text.slice(candidate.lineFrom, candidate.lineTo);
    verdict = line !== "" && regex.test(line);
    verdicts.set(key, verdict);
  }
  return verdict;
}

/** `checkFindingAllowed`, without commits. */
function findingAllowed(allowlists: readonly CompiledAllowlist[], candidate: Candidate, path: string | undefined, context: ScanContext): boolean {
  for (const allowlist of allowlists) {
    const { regex } = allowlist;
    const target = allowlist.target === "match" ? candidate.match : candidate.secret;
    const regexAllowed = regex !== undefined && (allowlist.target === "line" ? lineAllowed(allowlist, regex, candidate, context) : target !== "" && regex.test(target));
    const stopword = containsStopword(allowlist, candidate.secret);
    if (allowlist.and) {
      const checks: boolean[] = [];
      if (allowlist.paths) checks.push(path !== undefined && path !== "" && allowlist.paths.test(path));
      if (allowlist.regex) checks.push(regexAllowed);
      if (allowlist.stopwords.length > 0) checks.push(stopword);
      if (checks.every(Boolean)) return true;
    } else if (regexAllowed || stopword) return true;
  }
  return false;
}

interface RawFinding extends SecretFinding {
  readonly secret: string;
  /** Start of the line the match begins on, for the generic-rule filter. */
  readonly lineStart: number;
  readonly generic: boolean;
}

/** One rule over the text (`detectRule`). */
function detectRule(rule: CompiledRule, rules: SecretRules, context: ScanContext, path: string | undefined): RawFinding[] {
  const { text, lines } = context;
  if (pathAllowed(rule.allowlists, path)) return [];
  // A rule for certain files applies to text from anywhere else only when the file isn't known.
  if (rule.path && path !== undefined && path !== "" && !rule.path.test(path)) return [];
  const findings: RawFinding[] = [];
  for (const found of rule.search(text)) {
    const raw = found[0];
    if (raw === "") continue;
    // gitleaks trims newlines from both ends of the match.
    const lead = raw.length - raw.replace(/^\n+/, "").length;
    const match = raw.replace(/^\n+/, "").replace(/\n+$/, "");
    const matchStart = found.index + lead;
    let secret = match;
    let start = matchStart;
    const groups = found.indices;
    if (found.length >= 2 && groups) {
      if (rule.secretGroup !== undefined && rule.secretGroup > 0) {
        const group = found[rule.secretGroup];
        const at = groups[rule.secretGroup];
        if (group === undefined || at === undefined) continue;
        secret = group;
        start = at[0];
      } else {
        for (let index = 1; index < found.length; index++) {
          const group = found[index];
          const at = groups[index];
          if (group !== undefined && group !== "" && at !== undefined) {
            secret = group;
            start = at[0];
            break;
          }
        }
      }
    }
    if (rule.entropy !== undefined && rule.entropy !== 0 && shannonEntropy(secret) <= rule.entropy) continue;
    // The line or lines holding the match.
    const lineStart = lines.lineStart(matchStart);
    const candidate: Candidate = { secret, match, lineFrom: lineStart, lineTo: lines.lineEnd(matchStart + match.length) };
    if (findingAllowed(rules.global, candidate, path, context)) continue;
    if (findingAllowed(rule.allowlists, candidate, path, context)) continue;
    findings.push({ kind: rule.id, start, end: start + secret.length, source: "rule", secret, lineStart, generic: rule.generic });
  }
  return findings;
}

/**
 * gitleaks' `filter`: a generic finding goes when a specific rule found a secret containing it on
 * the same line. (gitleaks also asks that the two rules differ; a generic rule's id says
 * `generic` and a specific one's doesn't, so they always do.) The specific secrets are grouped
 * by line and deduplicated, each generic secret is looked up once per line, and a line with
 * many specific secrets gets a `ContainmentIndex`, so neither the usual case (the same secret
 * found by both) nor a long line full of findings (minified JSON) compares every pair.
 */
export function dropShadowedGeneric<Finding extends Pick<RawFinding, "generic" | "lineStart" | "secret">>(findings: readonly Finding[]): Finding[] {
  const specific = new Map<number, Set<string>>();
  for (const finding of findings) {
    if (finding.generic) continue;
    let secrets = specific.get(finding.lineStart);
    if (!secrets) specific.set(finding.lineStart, (secrets = new Set()));
    secrets.add(finding.secret);
  }
  const lines = new Map<number, { readonly verdicts: Map<string, boolean>; index: ContainmentIndex | undefined }>();
  const shadowed = (finding: Finding): boolean => {
    const secrets = specific.get(finding.lineStart);
    if (!secrets) return false;
    let line = lines.get(finding.lineStart);
    if (!line) lines.set(finding.lineStart, (line = { verdicts: new Map(), index: undefined }));
    let verdict = line.verdicts.get(finding.secret);
    if (verdict === undefined) {
      if (secrets.has(finding.secret)) verdict = true;
      else if (secrets.size <= INDEX_FROM) verdict = [...secrets].some((secret) => secret.includes(finding.secret));
      else verdict = (line.index ??= new ContainmentIndex([...secrets])).containedIn(finding.secret);
      line.verdicts.set(finding.secret, verdict);
    }
    return verdict;
  };
  return findings.filter((finding) => !finding.generic || !shadowed(finding));
}

/** Lines with more distinct specific secrets than this get a `ContainmentIndex`. */
const INDEX_FROM = 16;
/** The window length `ContainmentIndex` indexes. */
const GRAM = 8;

/**
 * Answers whether a string occurs in any of a list of strings, as `list.some((each) =>
 * each.includes(needle))` does, without trying each one: every GRAM-character window of each
 * string is indexed by a hash. A needle of GRAM or more characters is looked for only in the
 * strings holding its rarest window (none holding one of its windows means no string holds it);
 * shorter needles are tried against every string.
 */
export class ContainmentIndex {
  readonly #strings: readonly string[];
  /** Window hash to the strings (by index) holding a window with that hash, each once. */
  readonly #holders = new Map<number, number[]>();

  constructor(strings: readonly string[]) {
    this.#strings = strings;
    strings.forEach((string, index) => {
      for (const hash of windowHashes(string)) {
        let holders = this.#holders.get(hash);
        if (!holders) this.#holders.set(hash, (holders = []));
        if (holders[holders.length - 1] !== index) holders.push(index);
      }
    });
  }

  containedIn(needle: string): boolean {
    if (needle.length < GRAM) return this.#strings.some((string) => string.includes(needle));
    let rarest: readonly number[] | undefined;
    for (const hash of windowHashes(needle)) {
      const holders = this.#holders.get(hash);
      if (!holders) return false;
      if (!rarest || holders.length < rarest.length) rarest = holders;
    }
    return (rarest ?? []).some((index) => (this.#strings[index] ?? "").includes(needle));
  }
}

/** A polynomial hash of each GRAM-unit window of the string, rolled along it (mod 2^32). */
function* windowHashes(string: string): Generator<number> {
  if (string.length < GRAM) return;
  const BASE = 0x01000193;
  // BASE^(GRAM - 1), to take the unit leaving the window out.
  let top = 1;
  for (let i = 1; i < GRAM; i++) top = Math.imul(top, BASE);
  let hash = 0;
  for (let i = 0; i < string.length; i++) {
    if (i >= GRAM) hash = (hash - Math.imul(string.charCodeAt(i - GRAM), top)) | 0;
    hash = (Math.imul(hash, BASE) + string.charCodeAt(i)) | 0;
    if (i >= GRAM - 1) yield hash;
  }
}

// ── The entropy check (Mermaide's own) ─────────────────────────────────────────────

export interface EntropyCheck {
  /** Shortest token checked. */
  readonly minLength: number;
  /** Longest token checked: longer runs are data (images, blobs), not credentials. */
  readonly maxLength: number;
  /** Bits per character a token must reach. */
  readonly threshold: number;
}

/**
 * Defaults: tokens of 32–256 characters from the base64 and base64url alphabets that mix upper
 * case, lower case, and digits, with at least 4.5 bits per character (4.25 at 32 characters).
 * Hex (hashes, UUIDs, commit ids) tops out at 4 bits, so it never qualifies.
 */
export const DEFAULT_ENTROPY_CHECK: EntropyCheck = { minLength: 32, maxLength: 256, threshold: 4.5 };

/** A run of base64 or base64url characters, with its padding: `=` elsewhere separates a name from its value. */
const TOKEN = /[A-Za-z0-9+/_-]{32,}={0,3}/g;
/** Digests that name their algorithm: lockfile integrity (`sha512-…`), go.sum (`h1:…`), `sha256:…`. */
const DIGEST_PREFIX = /(?:^|[^A-Za-z0-9])(?:sha(?:1|224|256|384|512)|md5|h1)[-:]$/i;
const DIGEST_TOKEN = /^(?:sha(?:1|224|256|384|512)|md5)-/i;

/**
 * Bits per character a token must reach: the threshold, or less for short tokens, which can't
 * reach it even when random (32 random base64 characters average about 4.6 bits).
 */
const entropyNeeded = (length: number, check: EntropyCheck): number => Math.min(check.threshold, Math.log2(length) - 0.75);

/** A word, a camelCase or PascalCase name, an acronym, or a number. */
const READABLE = /^(?:[A-Za-z][a-z]+|[A-Z]+[a-z]*|[a-z]+(?:[A-Z][a-z]+)+|[A-Z][a-z]+(?:[A-Z][a-z]+)+|\d+)$/;

/**
 * Paths, URLs, and long identifiers (`packages/jest-worker/src`, `Cannot_find_module_0_2307`)
 * split into readable words. Random text almost never does: a segment of three or more random
 * base64 characters is all lowercase less than 7% of the time.
 */
function wordy(token: string): boolean {
  const segments = token.split(/[/_-]+/).filter((segment) => segment !== "");
  if (segments.length < 3) return false;
  return segments.filter((segment) => segment.length >= 2 && READABLE.test(segment)).length * 2 >= segments.length;
}

/** An alphabet (`A–Z a–z 0–9 + /`, nanoid's `urlAlphabet`): every character appears once. Random tokens of 32 or more repeat some. */
const alphabet = (token: string): boolean => new Set(token).size === token.length;

/** How long a line must be to count as part of a wrapped base64 block (PEM wraps at 64, MIME at 76). */
const BLOCK_LINE = 60;

/**
 * Whether the line `[lineStart, lineEnd)` is one token of at least `minLength` characters, once
 * trimmed. `lengths` remembers each line's answer by its start (the trimmed length, or -1 when
 * it isn't all token characters), so many tokens on one long line read it once.
 */
function wholeLineToken(text: string, lineStart: number, lineEnd: number, minLength: number, lengths: Map<number, number>): boolean {
  let length = lengths.get(lineStart);
  if (length === undefined) {
    const line = text.slice(lineStart, lineEnd).trim();
    length = /^[A-Za-z0-9+/_=-]+$/.test(line) ? line.length : -1;
    lengths.set(lineStart, length);
  }
  return length >= minLength;
}

function entropyFindings(text: string, check: EntropyCheck, lines: LineIndex): SecretFinding[] {
  const findings: SecretFinding[] = [];
  const lengths = new Map<number, number>();
  TOKEN.lastIndex = 0;
  for (const found of text.matchAll(TOKEN)) {
    let token = found[0];
    const start = found.index;
    if (token.length > check.maxLength) continue;
    // Padding and separators at the edges don't count toward the secret.
    token = token.replace(/[=_-]+$/, "");
    if (token.length < check.minLength) continue;
    if (!/[A-Z]/.test(token) || !/[a-z]/.test(token) || !/[0-9]/.test(token)) continue;
    if (DIGEST_TOKEN.test(token)) continue;
    const before = text.slice(Math.max(0, start - 16), start);
    if (DIGEST_PREFIX.test(before) || /base64,$/i.test(before)) continue;
    if (wordy(token) || alphabet(token)) continue;
    // A line of a base64 block (a wrapped blob or a certificate body, lines of 60 or more
    // characters with a shorter last one) is data.
    const lineStart = lines.lineStart(start);
    const lineEnd = lines.lineEnd(start);
    if (wholeLineToken(text, lineStart, lineEnd, check.minLength, lengths)) {
      const previousStart = lineStart === 0 ? -1 : lines.lineStart(lineStart - 1);
      const previous = previousStart >= 0 && wholeLineToken(text, previousStart, lineStart - 1, BLOCK_LINE, lengths);
      const next = lineEnd < text.length && wholeLineToken(text, lineEnd + 1, lines.lineEnd(lineEnd + 1), BLOCK_LINE, lengths);
      if (previous || (next && token.length >= BLOCK_LINE)) continue;
    }
    if (shannonEntropy(token) < entropyNeeded(token.length, check)) continue;
    findings.push({ kind: "high-entropy-string", start, end: start + token.length, source: "entropy" });
  }
  return findings;
}

// ── The redactor ───────────────────────────────────────────────────────────────────

/** Somewhere to put values the Core substituted for `$env:` references, so they're redacted too. */
export interface KnownSecrets {
  remember(name: string, value: string): void;
}

/** Shorter substituted values aren't searched for: they'd match ordinary text. */
export const MIN_KNOWN_SECRET_LENGTH = 8;

const PRIORITY: Record<SecretFinding["source"], number> = { reference: 3, rule: 2, entropy: 1 };

/**
 * Finds and replaces secrets in text before it enters a model's context (R10.5; design:
 * "Secrets"): gitleaks' rules, an entropy check on long tokens, and the values the Core
 * substituted for `$env:` references. The same text always comes out the same, so redacted
 * history stays byte-stable for provider prompt caches.
 */
export class Redactor implements KnownSecrets {
  readonly #rules: SecretRules;
  readonly #entropy: EntropyCheck | undefined;
  /** Substituted values by value, with the reference name. Held in memory only, never written anywhere. */
  readonly #known = new Map<string, string>();

  constructor(options: { readonly rules?: SecretRules; readonly entropy?: EntropyCheck | false } = {}) {
    this.#rules = options.rules ?? gitleaksRules();
    this.#entropy = options.entropy === false ? undefined : (options.entropy ?? DEFAULT_ENTROPY_CHECK);
  }

  remember(name: string, value: string): void {
    if (value.length < MIN_KNOWN_SECRET_LENGTH || this.#known.has(value)) return;
    this.#known.set(value, name);
  }

  /** Every secret in the text, overlaps merged, in text order. */
  detect(text: string, options: ScanOptions = {}): SecretFinding[] {
    if (text === "") return [];
    const found: SecretFinding[] = [];
    for (const [value, name] of this.#known) {
      for (let at = text.indexOf(value); at !== -1; at = text.indexOf(value, at + value.length)) found.push({ kind: `$env:${name}`, start: at, end: at + value.length, source: "reference" });
    }
    const context = scanContext(text);
    // Appended one by one: spreading a list of findings as arguments overflows the stack past about 100,000.
    for (const finding of this.#ruleFindings(context, options.path)) found.push(finding);
    if (this.#entropy) for (const finding of entropyFindings(text, this.#entropy, context.lines)) found.push(finding);
    return mergeFindings(found);
  }

  redact(text: string, options: ScanOptions = {}): RedactionResult {
    const findings = this.detect(text, options);
    if (findings.length === 0) return { text, findings };
    let out = "";
    let at = 0;
    for (const finding of findings) {
      out += text.slice(at, finding.start) + redactionPlaceholder(finding.kind);
      at = finding.end;
    }
    return { text: out + text.slice(at), findings };
  }

  #ruleFindings(context: ScanContext, path: string | undefined): RawFinding[] {
    // The prefilter: which keywords appear at all, then only the rules that have one (or none).
    const present = keywordScanner(this.#rules.keywords).present(context.text.toLowerCase());
    const findings: RawFinding[] = [];
    for (const rule of this.#rules.rules) {
      if (rule.keywords.length > 0 && !rule.keywords.some((keyword) => present.has(keyword))) continue;
      for (const finding of detectRule(rule, this.#rules, context, path)) findings.push(finding);
    }
    return dropShadowedGeneric(findings);
  }
}

/**
 * One span per secret. A finding that overlaps a stronger one (a substituted value, then a named
 * rule, then entropy) is dropped, so a token that runs into a key's name (`//ghp_…`,
 * `GH_TOKEN=github_pat_…`) doesn't take the name with it. Overlapping findings of the same
 * strength become one span, labeled by the earliest (then the longest).
 */
export function mergeFindings(findings: readonly SecretFinding[]): SecretFinding[] {
  const valid = findings.filter((finding) => finding.end > finding.start);
  // For each strength, the spans of every stronger finding, sorted and merged, so whether a
  // finding overlaps one is a binary search rather than a pass over every other finding.
  const byStart = [...valid].sort((a, b) => a.start - b.start);
  const stronger = new Map<number, { readonly starts: number[]; readonly ends: number[] }>();
  const strongerThan = (priority: number): { readonly starts: number[]; readonly ends: number[] } => {
    let spans = stronger.get(priority);
    if (spans) return spans;
    spans = { starts: [], ends: [] };
    for (const finding of byStart) {
      if (PRIORITY[finding.source] <= priority) continue;
      const last = spans.ends.length - 1;
      if (last >= 0 && finding.start <= (spans.ends[last] ?? 0)) spans.ends[last] = Math.max(spans.ends[last] ?? 0, finding.end);
      else {
        spans.starts.push(finding.start);
        spans.ends.push(finding.end);
      }
    }
    stronger.set(priority, spans);
    return spans;
  };
  const overlapsStronger = (finding: SecretFinding): boolean => {
    const { starts, ends } = strongerThan(PRIORITY[finding.source]);
    // The first merged span that ends after the finding starts; it overlaps when it starts before the finding ends.
    let low = 0;
    let high = ends.length;
    while (low < high) {
      const mid = (low + high) >>> 1;
      if ((ends[mid] ?? 0) <= finding.start) low = mid + 1;
      else high = mid;
    }
    return low < starts.length && (starts[low] ?? 0) < finding.end;
  };
  const kept = valid.filter((finding) => !overlapsStronger(finding));
  const sorted = kept.sort((a, b) => a.start - b.start || b.end - a.end);
  const merged: SecretFinding[] = [];
  for (const finding of sorted) {
    const last = merged.at(-1);
    if (last && finding.start < last.end) {
      merged[merged.length - 1] = { ...last, end: Math.max(last.end, finding.end) };
      continue;
    }
    merged.push({ kind: finding.kind, source: finding.source, start: finding.start, end: finding.end });
  }
  return merged;
}
