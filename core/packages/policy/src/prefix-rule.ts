// Copyright 2025 OpenAI
// SPDX-License-Identifier: Apache-2.0
// Ported from: openai/codex@e72da2b53805894878023d01949a25a082e0a5cb codex-rs/execpolicy/src/rule.rs
//
// Modified by the Mermaide contributors: `PatternToken`, `PrefixPattern::matches_prefix`, and the
// `match`/`not_match` example checks (`validate_match_examples`, `validate_not_match_examples`,
// with the example parsing from parser.rs) in TypeScript. Rules come from permissions.yaml's
// `prefix` field instead of Starlark `prefix_rule(...)`, and a list in the first position
// expands to one pattern per alternative, as Codex's parser does. Examples are checked against
// the one rule that declares them (Codex checks them against every rule parsed so far), and a
// string example is split with Mermaide's shell parser instead of shlex. Taken as-is: a prefix
// matches the command's leading words exactly, list elements are alternatives, and a rule whose
// example doesn't behave fails the load.

/** One word of a prefix: a literal, or a list of alternatives. */
export type PatternToken = string | readonly string[];

export interface PrefixPattern {
  readonly first: string;
  readonly rest: readonly PatternToken[];
}

const tokenMatches = (token: PatternToken, word: string): boolean => (typeof token === "string" ? token === word : token.includes(word));

/** The words of `argv` a pattern matched, or undefined. */
export function matchesPrefix(pattern: PrefixPattern, argv: readonly string[]): string[] | undefined {
  const length = pattern.rest.length + 1;
  if (argv.length < length || argv[0] !== pattern.first) return undefined;
  for (let i = 0; i < pattern.rest.length; i++) {
    const token = pattern.rest[i];
    const word = argv[i + 1];
    if (token === undefined || word === undefined || !tokenMatches(token, word)) return undefined;
  }
  return argv.slice(0, length);
}

/**
 * The patterns a `prefix` expands to: one per alternative of its first word (Codex keys rules by
 * program, so `[["bash", "sh"], "-c"]` becomes a `bash` rule and an `sh` rule). Later words keep
 * their alternatives; they aren't expanded into every combination.
 */
export function expandPrefix(prefix: readonly PatternToken[]): { ok: true; patterns: PrefixPattern[] } | { ok: false; message: string } {
  const [first, ...rest] = prefix;
  if (first === undefined) return { ok: false, message: "a prefix needs at least one word" };
  const firsts = typeof first === "string" ? [first] : [...first];
  if (firsts.length === 0 || firsts.some((word) => word.length === 0)) return { ok: false, message: "the first word of a prefix can't be empty" };
  for (const token of rest) {
    if (typeof token !== "string" && token.length === 0) return { ok: false, message: "a list of alternatives can't be empty" };
  }
  return { ok: true, patterns: firsts.map((word) => ({ first: word, rest })) };
}

/** A problem with a rule's examples: one that should match and didn't, or the reverse. */
export type ExampleProblem = { readonly kind: "did_not_match"; readonly examples: readonly string[] } | { readonly kind: "did_match"; readonly example: string };

/**
 * Check a rule against its own examples: every `match` example must match it, and no `notMatch`
 * example may. `matches` is the rule's matcher over a parsed example.
 */
export function checkExamples<T>(input: { readonly match: readonly T[]; readonly notMatch: readonly T[]; readonly matches: (example: T) => boolean; readonly render: (example: T) => string }): ExampleProblem | undefined {
  const unmatched = input.match.filter((example) => !input.matches(example)).map(input.render);
  if (unmatched.length > 0) return { kind: "did_not_match", examples: unmatched };
  const matched = input.notMatch.find((example) => input.matches(example));
  if (matched !== undefined) return { kind: "did_match", example: input.render(matched) };
  return undefined;
}
