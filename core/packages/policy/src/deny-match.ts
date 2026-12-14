// Copyright (c) 2024-2025 DeepSeek-TUI Contributors
// SPDX-License-Identifier: MIT
// Ported from: Hmbown/Codewhale@5765d80278f7184d187fa6682ba96b403a006523 crates/execpolicy/src/lib.rs
//
// Modified by the Mermaide contributors: `denied_prefix_matches` (with `command_word_matches`,
// `normalize_command`, `sanitize_shell_wrappers`, and `is_env_assignment`) and the
// `command_segments` fallback split, in TypeScript over argv arrays. A rule word may also carry
// `*`/`?` wildcards (`push*`), matched with wildcard.ts. The fallback split is used only when
// tree-sitter can't parse a command, so deny rules still hold against a broken command.
// Taken as-is: deny rules match over positional words, skipping flags (with and without a value
// after them) and leading `NAME=value` assignments, a rule word of `*` matches any run of words,
// the command word also matches by basename (`/bin/rm` is `rm`), matching ignores case, and a
// positional word that isn't in the rule ends the match (`git push` doesn't block
// `git checkout push`, and `rm` doesn't block `rmdir`).
import { match as wildcard } from "./wildcard.ts";

/** `FOO=bar`: a shell variable assignment in front of a command. */
export function isEnvAssignment(token: string): boolean {
  const eq = token.indexOf("=");
  if (eq <= 0) return false;
  return /^[A-Za-z_][A-Za-z0-9_]*$/.test(token.slice(0, eq));
}

/** Strip `$(`, `(`, `{` in front and `)`, `}`, `;` behind: pieces of a wrapper that crude splitting leaves on a word. */
function sanitizeShellWrappers(token: string): string {
  let rest = token;
  while (rest.startsWith("$(")) rest = rest.slice(2);
  return rest.replace(/^[({]+/, "").replace(/[)};]+$/, "");
}

const normalizeWords = (words: readonly string[]): string[] =>
  words
    .flatMap((word) => word.split(/\s+/))
    .map((word) => sanitizeShellWrappers(word.toLowerCase()))
    .filter((word) => word.length > 0);

/** The command word matches the rule's by exact text or by basename, but a rule that names a path needs that path. */
function commandWordMatches(ruleToken: string, commandToken: string): boolean {
  if (tokenMatches(ruleToken, commandToken)) return true;
  if (ruleToken.includes("/") || ruleToken.includes("\\")) return false;
  let base = commandToken.split(/[/\\]/).pop() ?? commandToken;
  if (process.platform === "win32" && !ruleToken.endsWith(".exe") && base.endsWith(".exe")) base = base.slice(0, -4);
  return tokenMatches(ruleToken, base);
}

const tokenMatches = (ruleToken: string, token: string): boolean => (/[*?]/.test(ruleToken) ? wildcard(token, ruleToken) : token === ruleToken);

/**
 * Whether a deny rule (its words) matches one command (its argv). Over-matching is the safe
 * direction for a deny, so a flag that may or may not take a value is tried both ways.
 */
export function deniedPrefixMatches(rule: readonly string[], command: readonly string[]): boolean {
  const ruleTokens = normalizeWords(rule);
  if (ruleTokens.length === 0) return false;
  const commandTokens = normalizeWords(command);
  // `FOO=bar git push` is still a `git push`.
  let start = commandTokens.findIndex((token) => !isEnvAssignment(token));
  if (start < 0) start = commandTokens.length;
  const seen = new Set<string>();
  const stack: [number, number][] = [[start, 0]];
  while (stack.length > 0) {
    const [i, j] = stack.pop() ?? [0, 0];
    if (j === ruleTokens.length) return true;
    const ruleToken = ruleTokens[j] ?? "";
    // A rule word of `*` matches zero or more command words of any shape.
    if (ruleToken === "*") {
      const key = `${i}:${j}`;
      if (!seen.has(key)) {
        seen.add(key);
        stack.push([i, j + 1]);
        if (i < commandTokens.length) stack.push([i + 1, j]);
      }
      continue;
    }
    const key = `${i}:${j}`;
    if (i >= commandTokens.length || seen.has(key)) continue;
    seen.add(key);
    const token = commandTokens[i] ?? "";
    const matched = j === 0 ? commandWordMatches(ruleToken, token) : tokenMatches(ruleToken, token);
    if (matched) stack.push([i + 1, j + 1]);
    if (token.startsWith("-") || (process.platform === "win32" && /^\/[a-z]$/.test(token))) {
      // An unrelated flag can be skipped, alone or with the value after it.
      stack.push([i + 1, j]);
      if (!token.includes("=")) stack.push([i + 2, j]);
    }
  }
  return false;
}

/**
 * Split a command on `&&`, `||`, `;`, `|`, `&`, and newlines, without parsing it. Over-splitting
 * only makes deny matching stricter. Used when the command doesn't parse.
 */
export function commandSegments(command: string): string[] {
  return command
    .replaceAll("&&", "\n")
    .replaceAll("||", "\n")
    .replace(/[&|;]/g, "\n")
    .split("\n")
    .map((segment) => segment.trim())
    .filter((segment) => segment.length > 0);
}

/**
 * Mermaide: crude word splitting for the fallback. Whitespace, with quotes removed, `$(` and
 * backtick bodies split out, and redirects (`2>file`, `{fd}>file`, `> file`) dropped with their
 * targets, so the words left are the ones the command would get.
 */
export function crudeWords(segment: string): string[] {
  const tokens = segment
    .replace(/[`'"]/g, " ")
    .replace(/\$\(/g, " ")
    .split(/\s+/)
    .filter((word) => word.length > 0);
  const words: string[] = [];
  let skipTarget = false;
  for (const token of tokens) {
    if (skipTarget) {
      skipTarget = false;
      continue;
    }
    const redirect = /^(.*?)(\d*|\{\w+\})([<>]+[&|]?)(.*)$/.exec(token);
    if (!redirect) {
      words.push(token);
      continue;
    }
    if (redirect[1]) words.push(redirect[1]);
    if (!redirect[4]) skipTarget = true;
  }
  return words;
}
